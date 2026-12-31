// notifier.ts - 系统通知封装（Electron Notification；不可用/异常时静默降级，不向调用方抛错）
import { Notification } from 'electron'

export interface NotifyOptions {
  silent?: boolean
}

/** 弹出一条系统通知；返回是否成功触发（不支持/异常返回 false） */
export function showSystemNotification(title: string, body: string, opts: NotifyOptions = {}): boolean {
  try {
    if (!Notification.isSupported()) return false
    const notice = new Notification({
      title: String(title || '视频合并工具'),
      body: String(body || ''),
      silent: opts.silent === true
    })
    notice.show()
    return true
  } catch {
    return false
  }
}
