// MonitorDanmakuStrip.tsx - 监控室顶部独立弹幕槽：弹幕从右向左滚动，不覆盖监控画面；自带发送框并本地持久化
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { SendOutlined } from '@ant-design/icons'
import {
  DANMAKU_EMIT_INTERVAL_MS,
  DANMAKU_LANE_COUNT,
  DANMAKU_MAX_LENGTH,
  DANMAKU_MESSAGES_KEY,
  appendDanmakuMessage,
  danmakuDurationMs,
  loadDanmakuMessages,
  normalizeDanmakuText,
  pickDanmakuLane,
  pickNextDanmaku,
  saveDanmakuMessages,
  type ActiveDanmaku,
} from './monitorDanmaku'

interface DanmakuItem extends ActiveDanmaku {
  id: number
  text: string
}

/** 每条轨道占 28px，两条轨道共 56px；全部位于网格上方独立区域，不遮挡监控画面。 */
const LANE_HEIGHT = 28
const BOOT_DELAY_MS = 350
const MAX_ACTIVE_ITEMS = 6

function MonitorDanmaku(): JSX.Element {
  const [items, setItems] = useState<DanmakuItem[]>([])
  const [draft, setDraft] = useState('')

  const messagesRef = useRef<string[]>(loadDanmakuMessages())
  const itemsRef = useRef<DanmakuItem[]>([])
  const cursorRef = useRef(0)
  const seqRef = useRef(1)
  const priorityRef = useRef<string[]>([])

  /** 尝试把一条弹幕放进空闲轨道；没有空闲轨道时返回 false，由调用方稍后重试。 */
  const emit = useCallback((text: string): boolean => {
    if (itemsRef.current.length >= MAX_ACTIVE_ITEMS) return false
    const now = Date.now()
    const lane = pickDanmakuLane(itemsRef.current, now, DANMAKU_LANE_COUNT)
    if (lane === null) return false
    const durationMs = danmakuDurationMs(text)
    const next = [...itemsRef.current, { id: seqRef.current, text, lane, startedAt: now, durationMs }]
    seqRef.current += 1
    itemsRef.current = next
    setItems(next)
    return true
  }, [])

  /** 发射一拍：优先发用户刚发的弹幕，其次按游标轮播本地弹幕池。 */
  const emitNext = useCallback((): void => {
    const priority = priorityRef.current
    if (priority.length > 0) {
      if (emit(priority[0])) priority.shift()
      return
    }
    const picked = pickNextDanmaku(messagesRef.current, cursorRef.current)
    if (!picked) return
    if (emit(picked.text)) cursorRef.current = picked.nextCursor
  }, [emit])

  // 定时轮播：组件只在弹幕显示时挂载，隐藏即卸载并清理定时器。
  useEffect(() => {
    const boot = window.setTimeout(() => emitNext(), BOOT_DELAY_MS)
    const timer = window.setInterval(() => emitNext(), DANMAKU_EMIT_INTERVAL_MS)
    return () => {
      window.clearTimeout(boot)
      window.clearInterval(timer)
    }
  }, [emitNext])

  // 跨窗口同步本地弹幕池（其它监控室窗口新增弹幕时刷新）
  useEffect(() => {
    const onStorage = (e: StorageEvent): void => {
      if (e.key && e.key !== DANMAKU_MESSAGES_KEY) return
      messagesRef.current = loadDanmakuMessages()
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  const handleSend = useCallback(
    (e: FormEvent): void => {
      e.preventDefault()
      const text = normalizeDanmakuText(draft)
      if (!text) return
      const next = appendDanmakuMessage(messagesRef.current, text)
      messagesRef.current = next
      saveDanmakuMessages(next)
      setDraft('')
      priorityRef.current.push(text)
      emitNext()
    },
    [draft, emitNext],
  )

  const handleAnimationEnd = useCallback((id: number): void => {
    const next = itemsRef.current.filter((item) => item.id !== id)
    itemsRef.current = next
    setItems(next)
  }, [])

  return (
    <div className="vm-mw-danmaku" data-testid="monitor-danmaku">
      <div className="vm-mw-danmaku-lane" role="region" aria-label="滚动弹幕">
        {items.map((item) => (
          <span
            key={item.id}
            className="vm-mw-danmaku-item"
            data-lane={item.lane}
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
      <form className="vm-mw-danmaku-form" onSubmit={handleSend}>
        <input
          className="vm-mw-danmaku-input"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="发条弹幕…"
          maxLength={DANMAKU_MAX_LENGTH}
          aria-label="弹幕内容"
        />
        <button type="submit" className="vm-mw-danmaku-send" aria-label="发送弹幕" title="发送弹幕">
          <SendOutlined />
        </button>
      </form>
    </div>
  )
}

export default MonitorDanmaku
