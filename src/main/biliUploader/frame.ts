// frame.ts - 用 ffmpeg 在 Node 侧截封面帧
//
// 为什么搬到这里（旧方案在页面里用 WebCodecs / <video> 截帧）：
//   1. 完全脱离渲染管线 —— 黑屏、最小化、锁屏都不影响（页面方案只有 WebCodecs 能免疫，
//      一旦回退到 <video> 元素就会挂起）
//   2. 不占 renderer 内存
//   3. 编码兼容性更强（ffmpeg 能解 H.265 等浏览器解不了的格式）
//   4. 产物是磁盘上的 jpg，直接交给 DOM.setFileInputFiles，无需 DataTransfer 中转

import { execFile } from 'child_process'
import { promisify } from 'util'
import { join } from 'path'
import { tmpdir } from 'os'
import { mkdirSync, existsSync, statSync, unlinkSync } from 'fs'
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg'

const execFileAsync = promisify(execFile)

/** 打包后路径在 app.asar 内，需重定向到 unpacked 目录 */
const FFMPEG_PATH = ffmpegInstaller.path.replace(/app\.asar(?!\.unpacked)/, 'app.asar.unpacked')

export interface FrameOptions {
  /** 截帧时间点（秒）。默认取 2s，短视频自动减半 */
  atSeconds?: number
  /** 输出目录，不填用系统临时目录 */
  outDir?: string
  /** 超时（毫秒） */
  timeoutMs?: number
}

export interface FrameResult {
  /** 4:3 比例封面（B站「首页推荐」） */
  ratio43: string
  /** 16:9 比例封面（B站「个人空间」） */
  ratio169: string
  /** 截帧来源时间点 */
  atSeconds: number
}

/**
 * 截取视频帧并裁成 4:3 与 16:9 两个比例。
 * B站 2026-10 改版后两个比例都要填，各对应一个隐藏的 image input。
 */
export async function captureCoverFrames(videoPath: string, opts: FrameOptions = {}): Promise<FrameResult> {
  if (!existsSync(videoPath) || !statSync(videoPath).isFile()) throw new Error(`视频文件不存在或不是文件: ${videoPath}`)
  if (!existsSync(FFMPEG_PATH)) throw new Error(`ffmpeg 不存在: ${FFMPEG_PATH}`)

  const outDir = opts.outDir || join(tmpdir(), 'video-merger-bili-covers')
  mkdirSync(outDir, { recursive: true })

  const timeout = opts.timeoutMs ?? 60000
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const base = join(outDir, `cover-${stamp}`)

  // 先探时长，短视频把截帧点压到一半以内（避免 seek 越界）
  let at = opts.atSeconds ?? 2
  try {
    const duration = await probeDuration(videoPath, timeout)
    if (Number.isFinite(duration) && duration > 0) at = Math.min(at, duration / 2)
    if (!Number.isFinite(at) || at < 0) at = 0
  } catch {
    // 探测失败不致命，按默认 2s 试
  }

  const ratio43 = `${base}-43.jpg`
  const ratio169 = `${base}-169.jpg`

  // 居中裁剪：4:3 → 1200x900；16:9 → 1280x720（失败时清理已生成的另一张临时封面）
  try {
    await runFfmpeg([
      '-y', '-protocol_whitelist', 'file', '-ss', String(at), '-i', videoPath,
      '-frames:v', '1',
      '-vf', "crop='min(iw,ih*4/3)':'min(ih,iw*3/4)',scale=1200:900:force_original_aspect_ratio=decrease,pad=1200:900:(ow-iw)/2:(oh-ih)/2",
      '-q:v', '3', ratio43,
    ], timeout)

    await runFfmpeg([
      '-y', '-protocol_whitelist', 'file', '-ss', String(at), '-i', videoPath,
      '-frames:v', '1',
      '-vf', "crop='min(iw,ih*16/9)':'min(ih,iw*9/16)',scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2",
      '-q:v', '3', ratio169,
    ], timeout)

    for (const f of [ratio43, ratio169]) {
      if (!existsSync(f) || statSync(f).size < 1024) {
        throw new Error(`截帧产物异常（文件过小或不存在）: ${f}`)
      }
    }

    return { ratio43, ratio169, atSeconds: at }
  } catch (err) {
    cleanupFrames(ratio43, ratio169)
    throw err
  }
}

async function runFfmpeg(args: string[], timeoutMs: number): Promise<void> {
  try {
    await execFileAsync(FFMPEG_PATH, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
  } catch (err) {
    const e = err as { stderr?: unknown; killed?: boolean; message?: unknown }
    const stderr = String(e?.stderr || '')
    const tail = stderr.split('\n').slice(-3).join(' | ')
    if (/Invalid data found|No such file/i.test(stderr)) {
      throw new Error(`视频文件损坏或格式不支持（${tail}）`)
    }
    if (e?.killed) throw new Error(`截帧超时（${timeoutMs}ms）`)
    throw new Error(`ffmpeg 截帧失败: ${tail || (typeof e?.message === 'string' ? e.message : 'unknown')}`)
  }
}

/** 只读时长，不解码（用 -f null 探测会慢，这里直接读容器） */
async function probeDuration(videoPath: string, timeoutMs: number): Promise<number> {
  // ffmpeg 本身没有 ffprobe，用 -i 拿 stderr 里的 Duration
  try {
    await execFileAsync(FFMPEG_PATH, ['-hide_banner', '-protocol_whitelist', 'file', '-i', videoPath], { timeout: timeoutMs, windowsHide: true })
    return NaN
  } catch (err) {
    const stderr = String((err as { stderr?: unknown })?.stderr || '')
    const m = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/)
    if (!m) return NaN
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
  }
}

/** 清理截帧临时文件 */
export function cleanupFrames(...paths: (string | null | undefined)[]): void {
  for (const p of paths) {
    if (!p) continue
    try { if (existsSync(p)) unlinkSync(p) } catch { /* ignore */ }
  }
}
