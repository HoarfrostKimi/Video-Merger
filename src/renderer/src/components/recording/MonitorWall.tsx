// MonitorWall.tsx - 监控室黑底多画面监播墙：基础网格 + 每房间跨度，纯函数自动排布与 localStorage 持久化；顶部独立弹幕槽 + 单格 HLS 生命周期由 MonitorWallCell 管理
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button, Modal, Select } from 'antd'
import { EyeInvisibleOutlined, EyeOutlined, SettingOutlined } from '@ant-design/icons'
import MonitorWallCell from './MonitorWallCell'
import MonitorDanmakuStrip from './MonitorDanmakuStrip'
import { loadDanmakuVisible, saveDanmakuVisible } from './monitorDanmaku'
import { PLATFORM_NAMES, type RecordingRoom } from './recordingApi'
import '../../assets/styles/monitor-wall.css'
import {
  MONITOR_WALL_STORAGE_KEY,
  addRoomToMonitorWall,
  loadMonitorWallState,
  placeItems,
  saveMonitorWallState,
  type MonitorWallState,
  type WallItem,
  type WallLayout,
} from './monitorWallLayout'

// 兼容 UI 侧其它模块的既有导入路径（RecordingConsoleView 从本文件导入这几个符号）。
export { MONITOR_WALL_STORAGE_KEY, loadMonitorWallState, saveMonitorWallState, addRoomToMonitorWall }
export type { MonitorWallState } from './monitorWallLayout'

interface MonitorWallProps {
  baseUrl: string
  rooms: RecordingRoom[]
  loading: boolean
  /** embedded：内嵌工作台（默认，保留现有外边距/圆角样式）；window：铺满视口的独立窗口模式。 */
  variant?: 'embedded' | 'window'
}

/** 房间显示名：上游数据里 owner 常与 name 相同（如「某主播」），相同则不重复拼接。 */
function roomLabelText(room: Pick<RecordingRoom, 'name' | 'owner'>): string {
  const name = room.name || ''
  const owner = room.owner || ''
  if (!owner || owner === name) return name
  return `${name} · ${owner}`
}

function layoutSpanOptions(layout: WallLayout): Array<{ value: number; label: string }> {
  const options: Array<{ value: number; label: string }> = []
  for (let n = 1; n <= layout; n += 1) options.push({ value: n, label: `${n} 列` })
  return options
}

function rowSpanOptions(layout: WallLayout): Array<{ value: number; label: string }> {
  const options: Array<{ value: number; label: string }> = []
  for (let n = 1; n <= layout; n += 1) options.push({ value: n, label: `${n} 行` })
  return options
}

function MonitorWall({ baseUrl, rooms, loading, variant = 'embedded' }: MonitorWallProps): JSX.Element {
  const [wall, setWall] = useState<MonitorWallState>(() => loadMonitorWallState())
  const [manageOpen, setManageOpen] = useState(false)
  const [addRoomId, setAddRoomId] = useState<string | undefined>(undefined)
  const [addColSpan, setAddColSpan] = useState(1)
  const [addRowSpan, setAddRowSpan] = useState(1)
  const [notice, setNotice] = useState('')
  const [danmakuVisible, setDanmakuVisible] = useState<boolean>(() => loadDanmakuVisible())

  const toggleDanmaku = useCallback((): void => {
    const next = !danmakuVisible
    saveDanmakuVisible(next)
    setDanmakuVisible(next)
  }, [danmakuVisible])

  // 监听外部（其它格子操作 / 其它窗口）写入：同一窗口走自定义事件，跨窗口走 storage 事件。
  useEffect(() => {
    const sync = (): void => setWall(loadMonitorWallState())
    window.addEventListener('vm-rec-monitor-wall-changed', sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener('vm-rec-monitor-wall-changed', sync)
      window.removeEventListener('storage', sync)
    }
  }, [])

  const commit = useCallback((next: MonitorWallState): void => {
    saveMonitorWallState(next)
    setWall(next)
    window.dispatchEvent(new CustomEvent('vm-rec-monitor-wall-changed'))
  }, [])

  const roomMap = useMemo(() => {
    const map = new Map<string, RecordingRoom>()
    for (const room of rooms) map.set(room.id, room)
    return map
  }, [rooms])

  const placement = useMemo(() => placeItems(wall.layout, wall.items), [wall])

  const occupiedSlots = useMemo(() => {
    const set = new Set<string>()
    for (const p of placement.placed) {
      for (let r = p.row; r < p.row + p.rowSpan; r += 1) {
        for (let c = p.col; c < p.col + p.colSpan; c += 1) {
          set.add(`${r},${c}`)
        }
      }
    }
    return set
  }, [placement])

  const emptyCells = useMemo(() => {
    const cells: Array<{ row: number; col: number }> = []
    for (let r = 0; r < wall.layout; r += 1) {
      for (let c = 0; c < wall.layout; c += 1) {
        if (!occupiedSlots.has(`${r},${c}`)) cells.push({ row: r, col: c })
      }
    }
    return cells
  }, [occupiedSlots, wall.layout])

  const changeLayout = useCallback(
    (layout: WallLayout) => {
      // 保留已有 items；归一化 + 重新排布后放不下的仍留在 items 中并在弹窗警示。
      commit({ layout, items: wall.items })
    },
    [wall.items, commit],
  )

  const removeItem = useCallback(
    (roomId: string) => {
      commit({ ...wall, items: wall.items.filter((it) => it.roomId !== roomId) })
    },
    [wall, commit],
  )

  /** 修改跨度：放不下或冲突时禁止并提示，保持原值不丢数据。 */
  const updateSpan = useCallback(
    (roomId: string, colSpan: number, rowSpan: number) => {
      const nextItems = wall.items.map((it) =>
        it.roomId === roomId ? { ...it, colSpan, rowSpan } : it,
      )
      const res = placeItems(wall.layout, nextItems)
      if (!res.placed.some((p) => p.roomId === roomId)) {
        setNotice('当前宽度/高度放不下或与其它格子冲突，已保留原值。')
        return
      }
      setNotice('')
      commit({ ...wall, items: nextItems })
    },
    [wall, commit],
  )

  const addItem = useCallback(() => {
    if (!addRoomId) {
      setNotice('请先选择要加入的直播间。')
      return
    }
    const candidate: WallItem = { roomId: addRoomId, colSpan: addColSpan, rowSpan: addRowSpan }
    const res = placeItems(wall.layout, [...wall.items, candidate])
    if (!res.placed.some((p) => p.roomId === addRoomId)) {
      setNotice('当前跨度超出剩余容量，无法加入。')
      return
    }
    commit({ ...wall, items: [...wall.items, candidate] })
    setAddRoomId(undefined)
    setAddColSpan(1)
    setAddRowSpan(1)
    setNotice('')
  }, [addRoomId, addColSpan, addRowSpan, wall, commit])

  /** 自动填入正在直播的房间：以 1×1 依次加入能放下的房间，放不下即停。 */
  const autoFill = useCallback((): void => {
    const occupied = new Set(wall.items.map((it) => it.roomId))
    const liveRooms = rooms.filter((r) => r.living && !occupied.has(r.id))
    let items = wall.items
    let added = 0
    for (const room of liveRooms) {
      const candidate: WallItem = { roomId: room.id, colSpan: 1, rowSpan: 1 }
      const res = placeItems(wall.layout, [...items, candidate])
      if (!res.placed.some((p) => p.roomId === room.id)) break
      items = [...items, candidate]
      added += 1
    }
    if (added > 0) commit({ ...wall, items })
  }, [wall, rooms, commit])

  const addOptions = useMemo(
    () =>
      rooms
        .filter((room) => !wall.items.some((it) => it.roomId === room.id))
        .map((room) => {
          const platform = room.platform ? PLATFORM_NAMES[room.platform] || room.platform : ''
          const status = room.living ? '（直播中）' : '（未开播）'
          return {
            value: room.id,
            label: `${roomLabelText(room)}${platform ? ` · ${platform}` : ''}${status}`,
          }
        }),
    [rooms, wall.items],
  )

  const colSpanOptions = layoutSpanOptions(wall.layout)
  const rowSpanOpts = rowSpanOptions(wall.layout)
  const unplacedNames = placement.unplaced.map((u) => {
    const room = roomMap.get(u.roomId)
    return room ? room.name : u.roomId
  })

  return (
    <div className={`vm-mw-wall ${variant === 'window' ? 'vm-mw-wall--window' : ''}`}>
      <div className="vm-mw-topbar">
        {danmakuVisible && <MonitorDanmakuStrip rooms={rooms} />}
        <div className="vm-mw-capsule">
          <span className="vm-mw-capsule-text">
            监控室 {wall.layout} × {wall.layout} · 已使用 {placement.occupiedCells} / {placement.totalCells} 格
          </span>
          <Button
            size="small"
            type="text"
            icon={danmakuVisible ? <EyeOutlined /> : <EyeInvisibleOutlined />}
            onClick={toggleDanmaku}
            aria-pressed={danmakuVisible}
            title={danmakuVisible ? '隐藏弹幕' : '显示弹幕'}
          >
            {danmakuVisible ? '隐藏弹幕' : '显示弹幕'}
          </Button>
          <Button size="small" type="text" icon={<SettingOutlined />} onClick={() => setManageOpen(true)}>
            管理
          </Button>
        </div>
      </div>

      <div
        className="vm-mw-grid"
        style={{
          gridTemplateColumns: `repeat(${wall.layout}, 1fr)`,
          gridTemplateRows: `repeat(${wall.layout}, 1fr)`,
        }}
      >
        {placement.placed.map((p, i) => (
          <MonitorWallCell
            key={p.roomId}
            slot={i}
            roomId={p.roomId}
            room={roomMap.get(p.roomId)}
            baseUrl={baseUrl}
            style={{
              gridColumn: `${p.col + 1} / span ${p.colSpan}`,
              gridRow: `${p.row + 1} / span ${p.rowSpan}`,
            }}
          />
        ))}
        {emptyCells.map((cell) => (
          <div
            className="vm-mw-cell vm-mw-cell-empty"
            key={`empty-${cell.row}-${cell.col}`}
            style={{
              gridColumn: `${cell.col + 1} / span 1`,
              gridRow: `${cell.row + 1} / span 1`,
            }}
          >
            <span className="vm-mw-cell-empty-hint">空格</span>
          </div>
        ))}
      </div>

      {loading && rooms.length === 0 && (
        <div className="vm-mw-loading" role="status">正在加载监控室…</div>
      )}

      <Modal
        open={manageOpen}
        title="监播墙管理"
        onCancel={() => setManageOpen(false)}
        footer={null}
        width={780}
        className="vm-mw-modal"
        wrapClassName="vm-mw-modal-wrap"
      >
        <div className="vm-mw-manage-layout">
          <span className="vm-mw-manage-label">布局</span>
          <div className="vm-mw-layout-btns">
            {([2, 3, 4] as WallLayout[]).map((l) => (
              <button
                key={l}
                type="button"
                className={`vm-mw-layout-btn ${wall.layout === l ? 'is-active' : ''}`}
                onClick={() => changeLayout(l)}
              >
                {l} × {l}
              </button>
            ))}
          </div>
        </div>

        <div className="vm-mw-manage-toolbar">
          <Button onClick={autoFill}>自动填入正在直播的房间</Button>
          <span className="vm-mw-manage-hint">1×2 表示宽 1 列、高 2 行；格子按顺序自动排布，不能重叠，也不能超出当前网格。</span>
        </div>

        {notice && <div className="vm-mw-manage-notice">{notice}</div>}

        {unplacedNames.length > 0 && (
          <div className="vm-mw-manage-warning">
            以下直播间在当前布局下放不下，未占用墙位：{unplacedNames.join('、')}
          </div>
        )}

        <div className="vm-mw-manage-grid">
          <div className="vm-mw-manage-head">
            <span>直播间</span>
            <span>宽度（占列）</span>
            <span>高度（占行）</span>
            <span>操作</span>
          </div>

          <div className="vm-mw-manage-add">
            <Select
              allowClear
              showSearch
              optionFilterProp="label"
              placeholder="选择直播间加入"
              value={addRoomId}
              options={addOptions}
              onChange={(value: string | undefined) => setAddRoomId(value)}
              className="vm-mw-manage-add-select"
            />
            <Select
              value={addColSpan}
              options={colSpanOptions}
              onChange={(v: number) => setAddColSpan(v)}
              className="vm-mw-manage-span"
              title="宽度（占列）"
            />
            <Select
              value={addRowSpan}
              options={rowSpanOpts}
              onChange={(v: number) => setAddRowSpan(v)}
              className="vm-mw-manage-span"
              title="高度（占行）"
            />
            <Button type="primary" onClick={addItem}>添加</Button>
          </div>

          {wall.items.length === 0 && (
            <div className="vm-mw-manage-empty">暂无已分配房间，可从上方选择直播间添加，或点「自动填入正在直播的房间」。</div>
          )}

          {wall.items.map((item) => {
            const room = roomMap.get(item.roomId)
            const placed = placement.placed.some((p) => p.roomId === item.roomId)
            const label = room ? roomLabelText(room) : item.roomId
            return (
              <div className="vm-mw-manage-row" key={item.roomId}>
                <span className="vm-mw-manage-room" title={label}>
                  {label}
                  {!placed && <span className="vm-mw-manage-unplaced">未放置</span>}
                </span>
                <Select
                  value={item.colSpan}
                  options={colSpanOptions}
                  onChange={(v: number) => updateSpan(item.roomId, v, item.rowSpan)}
                  className="vm-mw-manage-span"
                  title="宽度（占列）"
                />
                <Select
                  value={item.rowSpan}
                  options={rowSpanOpts}
                  onChange={(v: number) => updateSpan(item.roomId, item.colSpan, v)}
                  className="vm-mw-manage-span"
                  title="高度（占行）"
                />
                <Button size="small" danger ghost onClick={() => removeItem(item.roomId)}>删除</Button>
              </div>
            )
          })}
        </div>
      </Modal>
    </div>
  )
}

export default MonitorWall
