// MonitorDanmakuStrip.tsx - 监控室顶部独立弹幕槽：订阅 B 站直播间真实弹幕并从右向左滚动，不覆盖监控画面
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  DANMAKU_DRAIN_INTERVAL_MS,
  DANMAKU_LANE_COUNT,
  DANMAKU_MAX_ACTIVE,
  DANMAKU_MAX_QUEUE,
  collectDanmakuTargets,
  danmakuDurationMs,
  normalizeDanmakuText,
  pickDanmakuLane,
  type ActiveDanmaku,
  type DanmakuTarget,
} from './monitorDanmaku'
import type { RecordingRoom } from './recordingApi'

interface DanmakuItem extends ActiveDanmaku {
  id: number
  text: string
  roomId: string
}

interface PendingDanmaku {
  roomId: string
  text: string
}

interface MonitorDanmakuStripProps {
  rooms: RecordingRoom[]
}

/** 每条轨道占 28px，两条轨道共 56px；全部位于网格上方独立区域，不遮挡监控画面。 */
const LANE_HEIGHT = 28

function MonitorDanmakuStrip({ rooms }: MonitorDanmakuStripProps): JSX.Element {
  const [items, setItems] = useState<DanmakuItem[]>([])

  const itemsRef = useRef<DanmakuItem[]>([])
  const queueRef = useRef<PendingDanmaku[]>([])
  const seqRef = useRef(1)

  const targets = useMemo(() => collectDanmakuTargets(rooms), [rooms])
  const targetsRef = useRef<DanmakuTarget[]>(targets)
  targetsRef.current = targets

  /** 尝试把队列里一条弹幕放进空闲轨道；轨道都占用时返回 false，由下个间隔重试。 */
  const emit = useCallback((item: PendingDanmaku): boolean => {
    if (itemsRef.current.length >= DANMAKU_MAX_ACTIVE) return false
    const now = Date.now()
    const lane = pickDanmakuLane(itemsRef.current, now, DANMAKU_LANE_COUNT)
    if (lane === null) return false
    const next = [
      ...itemsRef.current,
      {
        id: seqRef.current,
        text: item.text,
        roomId: item.roomId,
        lane,
        startedAt: now,
        durationMs: danmakuDurationMs(item.text),
      },
    ]
    seqRef.current += 1
    itemsRef.current = next
    setItems(next)
    return true
  }, [])

  /** 定时从待发队列取出真实弹幕：直播间弹幕可能瞬时爆发，排队逐个飘出避免糊成一片。 */
  const drain = useCallback((): void => {
    while (queueRef.current.length > 0) {
      if (!emit(queueRef.current[0])) return
      queueRef.current.shift()
    }
  }, [emit])

  useEffect(() => {
    const timer = window.setInterval(drain, DANMAKU_DRAIN_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [drain])

  // 订阅主进程转发来的实时弹幕；卸载时取消监听并退订所有直播间（主进程自动断开长连接）
  useEffect(() => {
    const api = window.api
    if (!api?.onLiveDanmaku || !api?.syncLiveDanmaku) return
    const unsubscribe = api.onLiveDanmaku((msg) => {
      if (!msg || typeof msg.text !== 'string' || typeof msg.roomId !== 'string') return
      if (!targetsRef.current.some((target) => target.roomId === msg.roomId)) return
      const text = normalizeDanmakuText(msg.text)
      if (!text) return
      const queue = queueRef.current
      if (queue.length >= DANMAKU_MAX_QUEUE) queue.shift()
      queue.push({ roomId: msg.roomId, text })
    })
    return () => {
      unsubscribe()
      try {
        void Promise.resolve(api.syncLiveDanmaku([])).catch(() => undefined)
      } catch {
        /* 窗口关闭瞬间忽略 */
      }
    }
  }, [])

  // 房间列表刷新后同步订阅集合（只包含正在直播的 B 站房间；主进程按需维护长连接）
  useEffect(() => {
    const api = window.api
    if (!api?.syncLiveDanmaku) return
    try {
      void Promise.resolve(api.syncLiveDanmaku(targets)).catch(() => undefined)
    } catch {
      /* IPC 不可用时忽略 */
    }
  }, [targets])

  const handleAnimationEnd = useCallback((id: number): void => {
    const next = itemsRef.current.filter((item) => item.id !== id)
    itemsRef.current = next
    setItems(next)
  }, [])

  const waitingHint = items.length === 0 && targets.length === 0

  return (
    <div className="vm-mw-danmaku" data-testid="monitor-danmaku">
      <div className="vm-mw-danmaku-lane" role="region" aria-label="直播间弹幕">
        {waitingHint && <span className="vm-mw-danmaku-hint">暂无正在直播的 B 站直播间弹幕</span>}
        {items.map((item) => (
          <span
            key={item.id}
            className="vm-mw-danmaku-item"
            data-lane={item.lane}
            data-room-id={item.roomId}
            style={{
              top: `${item.lane * LANE_HEIGHT + 2}px`,
              animationDuration: `${item.durationMs}ms`,
            }}
            onAnimationEnd={() => handleAnimationEnd(item.id)}
          >
            {item.text}
          </span>
        ))}
      </div>
    </div>
  )
}

export default MonitorDanmakuStrip
