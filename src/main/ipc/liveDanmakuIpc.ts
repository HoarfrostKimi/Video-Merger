// ipc/liveDanmakuIpc.ts - 监控室实时弹幕 IPC：渲染层同步想订阅的直播间，主进程转发收到的真实弹幕
import { ipcMain, webContents } from 'electron'
import { LiveDanmakuHub, type DouyinDanmakuTarget } from '../douyinDanmaku'
import { getErrorMessage } from '../../shared/errorMessage'

let hub: LiveDanmakuHub | null = null
const attachedSenders = new Set<number>()

function getHub(): LiveDanmakuHub {
  if (!hub) {
    hub = new LiveDanmakuHub((webContentsId, message) => {
      const wc = webContents.fromId(webContentsId)
      if (!wc || wc.isDestroyed()) return
      try {
        wc.send('live-danmaku:message', message)
      } catch {
        /* 窗口关闭瞬间忽略 */
      }
    })
  }
  return hub
}

/** 只保留 roomId/channelId/liveId 字段，丢弃渲染层传来的其它内容。 */
function sanitizeTargets(payload: unknown): DouyinDanmakuTarget[] {
  const rawRooms = payload && typeof payload === 'object' ? (payload as { rooms?: unknown }).rooms : null
  if (!Array.isArray(rawRooms)) return []
  const out: DouyinDanmakuTarget[] = []
  for (const item of rawRooms) {
    if (!item || typeof item !== 'object') continue
    const record = item as { roomId?: unknown; channelId?: unknown; liveId?: unknown }
    if (typeof record.roomId !== 'string' || typeof record.channelId !== 'string') continue
    const target: DouyinDanmakuTarget = { roomId: record.roomId, channelId: record.channelId }
    if (typeof record.liveId === 'string') target.liveId = record.liveId
    out.push(target)
  }
  return out
}

export function registerLiveDanmakuIpc(): void {
  const activeHub = getHub()

  ipcMain.handle('live-danmaku:sync', async (event, payload: unknown) => {
    try {
      const senderId = event.sender.id
      activeHub.sync(senderId, sanitizeTargets(payload))
      if (!attachedSenders.has(senderId)) {
        attachedSenders.add(senderId)
        event.sender.once('destroyed', () => {
          attachedSenders.delete(senderId)
          getHub().clearSubscriber(senderId)
        })
      }
      return { success: true }
    } catch (e) {
      return { success: false, message: getErrorMessage(e, '同步实时弹幕订阅失败') }
    }
  })
}

/** 应用退出时断开所有弹幕连接与定时器。 */
export function disposeLiveDanmaku(): void {
  hub?.disposeAll()
  hub = null
  attachedSenders.clear()
}
