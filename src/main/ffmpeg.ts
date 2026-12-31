import ffmpeg from 'fluent-ffmpeg'
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg'
import { join, dirname, basename } from 'path'
import { writeFileSync, unlinkSync, existsSync, mkdirSync, openSync, closeSync, statSync, statfsSync } from 'fs'
import { rename, copyFile, unlink } from 'fs/promises'
import { tmpdir } from 'os'
import { spawn, type ChildProcess } from 'child_process'
import { getErrorMessage } from '../shared/errorMessage'

// FFmpeg 路径解析：优先环境变量 VM_FFMPEG_PATH → 随包 resources/bin/ffmpeg.exe（可手动放新版 ffmpeg 覆盖旧构建）→ @ffmpeg-installer。
// 打包后 @ffmpeg-installer 路径在 app.asar 内，spawn 无法从 asar 虚拟文件系统启动 exe，需重定向到 unpacked 目录。
function resolveFfmpegPath(): string {
  const bundled = ffmpegInstaller.path.replace(/app\.asar(?!\.unpacked)/, 'app.asar.unpacked')
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const candidates = [
    process.env.VM_FFMPEG_PATH,
    resourcesPath ? join(resourcesPath, 'app.asar.unpacked', 'resources', 'bin', 'ffmpeg.exe') : '',
    process.env.NODE_ENV === 'development' || !resourcesPath ? join(process.cwd(), 'resources', 'bin', 'ffmpeg.exe') : '',
    bundled
  ]
  for (const candidate of candidates) {
    if (!candidate) continue
    try {
      if (existsSync(candidate)) return candidate
    } catch {
      /* 忽略不可访问的候选路径 */
    }
  }
  return bundled
}

export const FFMPEG_PATH = resolveFfmpegPath()
ffmpeg.setFfmpegPath(FFMPEG_PATH)

// 活跃的 ffmpeg 子进程（合并与转换共用，所有任务都登记，支持退出时统一清理）
const activeMerges = new Map<string, ChildProcess>()
// 并行任务磁盘空间预留（防止多路并发各自看到同一可用空间后一起超卖写满磁盘）
const diskReservations = new Map<string, number>()

export interface MergeVideoOutcome {
  warning?: string
  usedFiles: string[]
  skippedFiles: string[]
}

/** 纯函数：磁盘可用空间扣除其他并行任务预留后是否仍满足本任务 */
export function evaluateDiskReservation(
  availableBytes: number,
  reservedByOthers: number,
  requiredBytes: number
): { ok: boolean; shortageBytes: number } {
  const shortageBytes = requiredBytes - (availableBytes - reservedByOthers)
  return { ok: shortageBytes <= 0, shortageBytes: Math.max(0, shortageBytes) }
}

export function getActiveMergeCount(): number {
  return activeMerges.size
}

export function cancelAllMerges(): number {
  const keys = Array.from(activeMerges.keys())
  let n = 0
  for (const k of keys) if (cancelMerge(k)) n++
  return n
}

/** 探测 ffmpeg 可执行文件是否可用（设置页健康检查用） */
export function isFfmpegAvailable(): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    let child: ChildProcess | null = null
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(ok)
    }
    const timer = setTimeout(() => {
      try { child?.kill() } catch { /* ignore */ }
      finish(false)
    }, 8000)
    try {
      child = spawn(FFMPEG_PATH, ['-version'], { windowsHide: true })
      child.on('error', () => finish(false))
      child.on('close', (code) => finish(code === 0))
    } catch {
      finish(false)
    }
  })
}

/**
 * 格式化 FFmpeg 错误信息为友好的中文提示
 */
export function formatFfmpegError(stderr: string, exitCode: number): string {
  const last3Lines = stderr.split('\n').slice(-3).join('\n')

  if (/Permission denied|EACCES/i.test(stderr)) {
    return '没有权限写入输出目录，请检查输出路径设置'
  }
  if (/No such file or directory|ENOENT/i.test(stderr)) {
    return '源文件未找到，请检查文件是否存在'
  }
  if (/Invalid argument|Invalid data found/i.test(stderr)) {
    return '视频文件格式不兼容或文件损坏'
  }
  if (/Cannot allocate memory/i.test(stderr)) {
    return '系统内存不足，请关闭一些程序后重试'
  }
  if (exitCode === 137 || /SIGKILL/i.test(stderr)) {
    return '合并被系统终止（可能内存不足）'
  }
  return `合并失败，源文件可能存在问题。详情：${last3Lines}`
}

/**
 * 取消正在进行的合并任务
 */
export function cancelMerge(taskId: string): boolean {
  const child = activeMerges.get(taskId)
  if (!child) return false
  try {
    child.kill('SIGTERM')
    setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* already exited */ }
    }, 5000)
  } catch { /* ignore */ }
  activeMerges.delete(taskId)
  return true
}

/**
 * 获取当前活跃的合并任务 ID
 */
export function getActiveMergeTaskId(): string | null {
  const keys = Array.from(activeMerges.keys())
  return keys.length > 0 ? keys[0] : null
}

// 快速探测：只读取文件头信息，不处理整个文件（毫秒级完成）
function ffmpegProbe(filePath: string): Promise<{
  duration: number
  hasAudio: boolean
  hasVideo: boolean
  width: number
  height: number
  codec: string
}> {
  return new Promise((resolve) => {
    const defaultResult = { duration: 0, hasAudio: false, hasVideo: false, width: 0, height: 0, codec: '' }
    // 用 spawn 启动 ffmpeg -i，只读取文件头后立即 kill
    const child = spawn(FFMPEG_PATH, ['-i', filePath])
    let stderr = ''
    let settled = false

    // 10 秒超时兜底，防止损坏文件导致 spawn 进程永不退出
    const probeTimeout = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      resolve(defaultResult)
    }, 10000)

    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
      if (stderr.length > 32768) stderr = stderr.slice(-16384) // 环形截断，防损坏文件狂刷警告撑大内存
      // 一旦获取到 Duration 信息就立即终止，不需要读整个文件
      if (stderr.includes('Duration:')) {
        child.kill()
      }
    })

    child.on('close', () => {
      if (settled) return
      settled = true
      clearTimeout(probeTimeout)

      const durationMatch = stderr.match(/Duration:\s*(\d+):(\d+):(\d+\.\d+)/)
      let duration = 0
      if (durationMatch) {
        duration = parseFloat(durationMatch[1]) * 3600 +
                   parseFloat(durationMatch[2]) * 60 +
                   parseFloat(durationMatch[3])
      }

      const videoMatch = stderr.match(/Stream\s+#\d+:\d+.*?:\s*Video:\s*(\w+).*?(\d{2,5})x(\d{2,5})/)
      const hasVideo = !!videoMatch
      const codec = videoMatch ? videoMatch[1] : '未知'
      const width = videoMatch ? parseInt(videoMatch[2]) : 0
      const height = videoMatch ? parseInt(videoMatch[3]) : 0

      const hasAudio = /Stream\s+#\d+:\d+.*?:\s*Audio:/.test(stderr)

      resolve({ duration, hasAudio, hasVideo, width, height, codec })
    })

    child.on('error', () => {
      if (settled) return
      settled = true
      clearTimeout(probeTimeout)
      resolve({ duration: 0, hasAudio: false, hasVideo: false, width: 0, height: 0, codec: '' })
    })
  })
}

/**
 * 获取视频文件的基本信息（时长、编码、分辨率等）
 * @param filePath - 视频文件路径
 * @returns 视频信息对象，包含 duration、codec、width、height
 */
export function getVideoInfo(filePath: string): Promise<{
  duration: number
  codec: string
  width: number
  height: number
}> {
  return ffmpegProbe(filePath).then((info) => ({
    duration: info.duration,
    codec: info.codec,
    width: info.width,
    height: info.height
  }))
}

/**
 * 安全移动文件：优先 rename（同盘原子操作，零拷贝），失败时 fallback 到异步 copy+unlink。
 * 临时文件已放在输出目录内，正常情况下必走同盘 rename；fallback 仅防御极端情况，
 * 且用异步 API，不会像 copyFileSync 那样把主进程卡死数分钟。
 */
async function safeMoveFile(src: string, dest: string): Promise<void> {
  try {
    await rename(src, dest)
  } catch {
    // rename 不支持跨盘等场景，fallback 到异步 copy + unlink（copy 到中间文件再 rename 减少半截目标文件）
    const mid = `${dest}.copying-${Date.now()}`
    try {
      await copyFile(src, mid)
      await rename(mid, dest)
    } finally {
      try { await unlink(mid) } catch { /* ignore */ }
    }
    try { await unlink(src) } catch { /* ignore */ }
  }
}

/**
 * 安全替换最终输出文件：绝不先 unlink 原文件。
 * 先尝试同盘原子 rename 直接替换；失败时把旧文件改名到唯一备份再移入新文件，失败自动恢复备份。
 */
async function replaceOutputSafely(tempOutput: string, outputPath: string): Promise<void> {
  try {
    await rename(tempOutput, outputPath)
    return
  } catch {
    // 目标被占用/不允许直接覆盖时走备份路径
  }
  let backupPath: string | null = null
  if (existsSync(outputPath)) {
    backupPath = `${outputPath}.bak-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.mp4`
    try {
      await rename(outputPath, backupPath)
    } catch (e) {
      throw new Error(`无法替换已有文件（可能被占用）: ${getErrorMessage(e)}`)
    }
  }
  try {
    await safeMoveFile(tempOutput, outputPath)
    if (!existsSync(outputPath) || statSync(outputPath).size === 0) {
      throw new Error('输出文件验证失败（不存在或大小为 0）')
    }
  } catch (err) {
    if (backupPath && existsSync(backupPath)) {
      try {
        if (existsSync(outputPath)) unlinkSync(outputPath)
        await rename(backupPath, outputPath)
      } catch (restoreErr) {
        console.error('[ffmpeg] 原文件备份恢复失败，备份保留在:', backupPath, restoreErr)
      }
    }
    throw err
  }
  if (backupPath && existsSync(backupPath)) {
    try { unlinkSync(backupPath) } catch { /* ignore */ }
  }
}

/**
 * 合并多个 FLV 视频文件为一个 MP4 文件
 * 使用 stream copy 模式（不重新编码），速度极快
 *
 * 实现为 async 函数（此前是 new Promise(async executor) 反模式：
 * executor 内 await 之后抛异常会变成 unhandledRejection 而非 reject）。
 * spawn 事件段用 settled 标志统一收口，超时/取消/出错/成功只会结算一次。
 *
 * @param filePaths - 要合并的视频文件路径数组
 * @param outputPath - 输出文件路径
 * @param onProgress - 进度回调函数，参数为 0-100 的百分比
 * @param taskId - 可选的任务 ID，用于取消操作
 * @param estimatedDuration - 可选的外部预探测时长（秒），为 0 或不传时内部自动探测
 * @returns 合并结果（含 warning、实际参与合并 usedFiles 与被跳过/剔除 skippedFiles，供调用方判断是否记整场）
 */
export async function mergeVideos(
  filePaths: string[],
  outputPath: string,
  onProgress?: (percent: number) => void,
  taskId?: string,
  estimatedDuration?: number
): Promise<MergeVideoOutcome> {
  if (filePaths.length === 0) {
    throw new Error('没有选择任何文件')
  }

  const accessibleFiles: string[] = []
  const lockedFiles: string[] = []
  for (const p of filePaths) {
    try {
      const fd = openSync(p, 'r')
      closeSync(fd)
      accessibleFiles.push(p)
    } catch {
      lockedFiles.push(p)
    }
  }

  if (accessibleFiles.length === 0) {
    throw new Error(`所有源文件都被占用：${lockedFiles.length}个文件正在录制中，无法读取`)
  }
  if (lockedFiles.length > 0) {
    console.log(`警告：${lockedFiles.length}个文件正在录制中，已自动跳过`)
  }

  // 关键防御（2026-12-06 事故）：录制器开播瞬间会生成一个体积很小的 _PART000 残片，
  // 它只有音频流（实测 0.19 秒、仅 AAC）。concat + `-c copy` 的输出流布局由「第一个文件」决定，
  // 这个残片时间戳又比主文件早 1 秒、排在最前，于是整份成品只有音频、没有画面，
  // 后续画封面/投稿必然失败。合并前逐个快速探测，剔除没有视频流的分段。
  // 4 路并发探测：几十段的场次比串行快约 4 倍（探测只读文件头，毫秒级）。
  const hasVideoFlags = new Array<boolean>(accessibleFiles.length).fill(false)
  let probeIdx = 0
  const probeWorker = async (): Promise<void> => {
    while (probeIdx < accessibleFiles.length) {
      const i = probeIdx++
      const info = await ffmpegProbe(accessibleFiles[i])
      hasVideoFlags[i] = info.hasVideo
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, accessibleFiles.length) }, () => probeWorker()))
  const noVideoFiles = accessibleFiles.filter((_, i) => !hasVideoFlags[i])
  const withVideo = accessibleFiles.filter((_, i) => hasVideoFlags[i])
  accessibleFiles.forEach((p, i) => {
    if (!hasVideoFlags[i]) console.log(`[mergeVideos] 跳过无视频流的分段（可能是开播残片）: ${basename(p)}`)
  })
  if (withVideo.length === 0) {
    throw new Error('所选文件都没有视频流，无法合并')
  }
  if (withVideo.length !== accessibleFiles.length) {
    console.log(`[mergeVideos] ${accessibleFiles.length} 个文件中有 ${accessibleFiles.length - withVideo.length} 个无视频流，已剔除`)
    accessibleFiles.splice(0, accessibleFiles.length, ...withVideo)
  }
  const skippedFilesList = [...lockedFiles, ...noVideoFiles]

  const outDir = dirname(outputPath)
  try {
    mkdirSync(outDir, { recursive: true })
  } catch (err) {
    throw new Error(`无法创建输出目录: ${getErrorMessage(err)}`)
  }

  let totalDuration = estimatedDuration && estimatedDuration > 0 ? estimatedDuration : 0
  let totalSourceSize = 0
  // 只有未提供预探测时长时才内部探测（批量合并时已在外部并行探测）
  if (!estimatedDuration || estimatedDuration <= 0) {
    try {
      const firstInfo = await ffmpegProbe(accessibleFiles[0])
      const firstSize = statSync(accessibleFiles[0]).size
      let totalSize = 0
      for (const f of accessibleFiles) {
        try {
          totalSize += statSync(f).size
        } catch { /* ignore */ }
      }
      totalSourceSize = totalSize
      if (firstInfo.duration > 0 && firstSize > 0) {
        const bitrate = firstSize / firstInfo.duration
        totalDuration = totalSize / bitrate
      }
      console.log(`估算总时长: ${totalDuration.toFixed(1)}秒 (基于第一个文件推算)`)
    } catch {
      totalDuration = 0
    }
  } else {
    // 使用预探测时长：预探测只测了「第一个分段」的时长，多分段分组必须按文件大小
    // 比例折算成全组总时长，否则进度会在第一个分段的长度处就顶到 99.9% 并长时间停滞
    try {
      const firstSize = statSync(accessibleFiles[0]).size
      for (const f of accessibleFiles) {
        try {
          totalSourceSize += statSync(f).size
        } catch { /* ignore */ }
      }
      if (firstSize > 0 && totalSourceSize > 0) {
        totalDuration = estimatedDuration * (totalSourceSize / firstSize)
      }
      console.log(`使用预探测时长折算: 首段 ${estimatedDuration.toFixed(1)}秒 × 大小比 → 总时长 ${totalDuration.toFixed(1)}秒`)
    } catch {
      // 统计失败时退回预探测时长（进度可能偏快，但不影响合并本身）
      for (const f of accessibleFiles) {
        try {
          totalSourceSize += statSync(f).size
        } catch { /* ignore */ }
      }
    }
  }

  // 磁盘空间预检 + 并行预留登记：扣除其他已登记任务的预留，防止多路并发各自过检后把磁盘写满
  const uniqueSuffix = `${Date.now()}-${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  const reservationKey = `merge-disk-${uniqueSuffix}`
  let reservationBytes = 0
  const releaseReservation = (): void => { if (reservationBytes) diskReservations.delete(reservationKey) }

  try {
    if (typeof statfsSync === 'function') {
      const stats = statfsSync(outDir)
      const availableSpace = stats.bavail * stats.bsize
      const requiredSpace = totalSourceSize * 1.1
      let reservedByOthers = 0
      for (const v of diskReservations.values()) reservedByOthers += v
      const evalRes = evaluateDiskReservation(availableSpace, reservedByOthers, requiredSpace)
      if (!evalRes.ok) {
        const requiredMB = Math.ceil(requiredSpace / (1024 * 1024))
        const effectiveAvailMB = Math.ceil((availableSpace - reservedByOthers) / (1024 * 1024))
        throw new Error(`磁盘空间不足（已扣并行任务预留），需要 ${requiredMB} MB，可用余量 ${Math.max(0, effectiveAvailMB)} MB`)
      }
      reservationBytes = requiredSpace
      diskReservations.set(reservationKey, reservationBytes)
    }
  } catch (err) {
    releaseReservation()
    if (getErrorMessage(err).startsWith('磁盘空间不足')) throw err
    console.warn('警告：无法检查磁盘空间（statfsSync 不可用），跳过空间预检')
  }
  const listFile = join(tmpdir(), `merge-list-${uniqueSuffix}.txt`)
  const listContent = accessibleFiles
    .map((f) => `file '${f.replace(/'/g, "'\\''")}'`)
    .join('\n')
  try {
    writeFileSync(listFile, listContent, 'utf-8')
  } catch (err) {
    releaseReservation()
    throw err
  }

  // 临时输出直接放在输出目录内（隐藏文件，扫描器会跳过 . 开头文件）：
  // 之前写 os.tmpdir()（C: 盘），输出在 D: 盘时 rename 跨盘必失败，
  // 只能 copyFileSync 同步复制数 GB —— 主进程全程卡死，且 C: 空间不在预检范围内。
  // 同盘后 rename 只改目录项，零拷贝、瞬时完成。
  const tempOutput = join(outDir, `.merge-tmp-${uniqueSuffix}.mp4`)

  // 一步到位：concat demuxer 直接拼接 FLV 并输出为 MP4（stream copy，不重新编码）
  // 添加 -progress pipe:2 让 FFmpeg 以行缓冲模式输出进度到 stderr
  const args = [
    '-f', 'concat',
    '-safe', '0',
    '-i', listFile,
    '-c', 'copy',
    '-progress', 'pipe:2',
    '-y',
    tempOutput
  ]

  console.log('FFmpeg 合并命令: ffmpeg', args.join(' '))

  try {
  return await new Promise<MergeVideoOutcome>((resolve, reject) => {
    const child = spawn(FFMPEG_PATH, args)
    // 无外部 taskId 也生成内部键登记：退出前 cancelAllMerges 一定能找到并杀掉它
    const activeKey = taskId || `merge-${uniqueSuffix}`
    activeMerges.set(activeKey, child)

    // settled 收口：超时 / 出错 / 成功只结算一次，晚到的事件不再重复 reject/resolve
    let settled = false
    const cleanupTemps = (): void => {
      try { if (existsSync(tempOutput)) unlinkSync(tempOutput) } catch { /* ignore */ }
      try { if (existsSync(listFile)) unlinkSync(listFile) } catch { /* ignore */ }
    }
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timeoutHandle)
      activeMerges.delete(activeKey)
      releaseReservation()
      fn()
    }

    // 30 分钟超时兜底
    const timeoutHandle = setTimeout(() => {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* already exited */ }
      }, 5000)
      cleanupTemps()
      finish(() => reject(new Error('合并超时（30分钟），部分源文件可能正在录制中')))
    }, 30 * 60 * 1000)

    let stderrBuf = ''
    let lineCarry = ''
    let lastProgress = 0
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString()
      stderrBuf += text
      if (stderrBuf.length > 65536) stderrBuf = stderrBuf.slice(-32768) // stderr 环形上限 64KB
      if (!onProgress || totalDuration <= 0) return

      // 行缓冲：只解析以换行结束的完整行，防止 out_time_ms 跨 chunk 截断漏配或读到半截数字
      lineCarry += text
      if (lineCarry.length > 32768) lineCarry = lineCarry.slice(-4096)
      const lines = lineCarry.split(/\r?\n/)
      lineCarry = lines.pop() || ''
      for (const line of lines) {
        let currentSeconds: number | null = null
        const progressMatch = line.match(/out_time_ms=(\d+)/)
        if (progressMatch) {
          currentSeconds = parseInt(progressMatch[1], 10) / 1_000_000
        } else {
          const timeMatch = line.match(/time=(\d{2}):(\d{2}):(\d{2}\.\d{2})/)
          if (timeMatch) {
            currentSeconds =
              parseFloat(timeMatch[1]) * 3600 + parseFloat(timeMatch[2]) * 60 + parseFloat(timeMatch[3])
          }
        }
        if (currentSeconds !== null) {
          const pct = Math.min((currentSeconds / totalDuration) * 100, 99.9)
          if (pct > lastProgress) {
            lastProgress = pct
            onProgress(pct)
          }
        }
      }
    })

    child.on('close', (code) => {
      if (settled) return
      clearTimeout(timeoutHandle) // 子进程已退出，先停超时，避免收尾阶段误杀/误删

      try { if (existsSync(listFile)) unlinkSync(listFile) } catch { /* ignore */ }

      if (code !== 0) {
        const friendlyMsg = formatFfmpegError(stderrBuf, code ?? -1)
        console.error('FFmpeg 合并失败, exit code:', code, '\n', stderrBuf.split('\n').slice(-20).join('\n'))
        try { if (existsSync(tempOutput)) unlinkSync(tempOutput) } catch { /* ignore */ }
        finish(() => reject(new Error(friendlyMsg)))
        return
      }

      // 合并成功，安全移动输出文件（异步收尾，异常统一走 finish）
      void (async () => {
        try {
          if (!existsSync(tempOutput) || statSync(tempOutput).size === 0) {
            finish(() => reject(new Error('合并产出的文件无效（大小为 0 或不存在）')))
            return
          }

          await replaceOutputSafely(tempOutput, outputPath)

          const msgs: string[] = []
          if (lockedFiles.length > 0) msgs.push(`跳过了${lockedFiles.length}个正在录制/被占用的片段`)
          if (noVideoFiles.length > 0) msgs.push(`剔除了${noVideoFiles.length}个无视频流残片`)
          finish(() => resolve({
            warning: msgs.length ? `合并完成，但${msgs.join('、')}（未写入已合并场次记录）` : undefined,
            usedFiles: accessibleFiles.slice(),
            skippedFiles: skippedFilesList.slice()
          }))
        } catch (err) {
          try { if (existsSync(tempOutput)) unlinkSync(tempOutput) } catch { /* ignore */ }
          finish(() => reject(new Error(`移动输出文件失败: ${getErrorMessage(err)}`)))
        }
      })()
    })

    child.on('error', (err) => {
      cleanupTemps()
      finish(() => reject(new Error(`启动 FFmpeg 失败: ${err.message}`)))
    })
  })
  } catch (err) {
    releaseReservation()
    try { if (existsSync(tempOutput)) unlinkSync(tempOutput) } catch { /* ignore */ }
    try { if (existsSync(listFile)) unlinkSync(listFile) } catch { /* ignore */ }
    throw err
  }
}

/**
 * 将视频文件转换为 MP4 格式（重新编码）
 * 使用 H.264 视频编码 + AAC 音频编码
 * @param filePath - 输入视频文件路径
 * @param outputPath - 输出 MP4 文件路径
 * @param onProgress - 进度回调函数，参数为 0-100 的百分比
 */
export function convertToMp4(
  filePath: string,
  outputPath: string,
  onProgress?: (percent: number) => void,
  taskId?: string
): Promise<void> {
  const convertKey = taskId || `convert-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  return new Promise((resolve, reject) => {
    const outDir = dirname(outputPath)
    try {
      mkdirSync(outDir, { recursive: true })
    } catch (err) {
      reject(new Error(`无法创建输出目录: ${getErrorMessage(err)}`))
      return
    }

    // 磁盘空间预检（与 mergeVideos 同款）：重编码输出大小不定，按源文件 1.5 倍预留
    try {
      if (typeof statfsSync === 'function') {
        const stats = statfsSync(outDir)
        const availableSpace = stats.bavail * stats.bsize
        const requiredSpace = statSync(filePath).size * 1.5
        let reservedByOthers = 0
        for (const v of diskReservations.values()) reservedByOthers += v
        if (!evaluateDiskReservation(availableSpace, reservedByOthers, requiredSpace).ok) {
          const requiredMB = Math.ceil(requiredSpace / (1024 * 1024))
          const availableMB = Math.ceil(availableSpace / (1024 * 1024))
          reject(new Error(`磁盘空间不足，需要 ${requiredMB} MB，剩余 ${availableMB} MB`))
          return
        }
      }
    } catch (err) {
      if (getErrorMessage(err).startsWith('磁盘空间不足')) { reject(err); return }
      console.warn('警告：无法检查磁盘空间（statfsSync 不可用），跳过空间预检')
    }

    // 与 mergeVideos 同理：临时文件放输出目录内，同盘 rename 零拷贝；随机后缀防并行撞名
    const tempOutput = join(outDir, `.convert-temp-${Date.now()}-${Math.random().toString(36).slice(2, 10)}.mp4`)

    // 登记转换磁盘预留并在 finish 释放
    let convertReservation = 0
    try {
      if (typeof statfsSync === 'function') {
        convertReservation = statSync(filePath).size * 1.5
        diskReservations.set(convertKey, convertReservation)
      }
    } catch { convertReservation = 0 }

    // settled 收口：end / error / 超时只结算一次，晚到事件不再重复 resolve/reject
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timeoutHandle)
      if (convertReservation) diskReservations.delete(convertKey)
      activeMerges.delete(convertKey)
      fn()
    }

    const command = ffmpeg(filePath)
      .output(tempOutput)
      .videoCodec('libx264')
      .audioCodec('aac')
      .outputOptions(['-movflags', '+faststart'])
      .on('start', (cmd) => {
        console.log('FFmpeg 转换命令:', cmd)
        const proc = (command as unknown as { ffmpegProc?: ChildProcess }).ffmpegProc
        if (proc) activeMerges.set(convertKey, proc)
      })
      .on('progress', (info) => {
        if (onProgress && info.percent) {
          onProgress(Math.min(info.percent, 100))
        }
      })
      .on('end', () => {
        if (settled) return
        clearTimeout(timeoutHandle) // 先停超时，避免收尾阶段误删临时文件
        void (async () => {
          try {
            await replaceOutputSafely(tempOutput, outputPath)
            finish(() => resolve())
          } catch (err) {
            try { if (existsSync(tempOutput)) unlinkSync(tempOutput) } catch { /* ignore */ }
            finish(() => reject(new Error(`移动输出文件失败: ${getErrorMessage(err)}`)))
          }
        })()
      })
      .on('error', (err) => {
        try { if (existsSync(tempOutput)) unlinkSync(tempOutput) } catch { /* ignore */ }
        finish(() => reject(new Error(`转换失败: ${err.message}`)))
      })

    // 30 分钟超时机制
    const timeoutHandle = setTimeout(() => {
      try { command.kill('SIGTERM') } catch { /* ignore */ }
      setTimeout(() => {
        try { command.kill('SIGKILL') } catch { /* already exited */ }
      }, 5000)
      try { if (existsSync(tempOutput)) unlinkSync(tempOutput) } catch { /* ignore */ }
      finish(() => reject(new Error('转换超时（30分钟）')))
    }, 30 * 60 * 1000)

    command.run()
  })
}
