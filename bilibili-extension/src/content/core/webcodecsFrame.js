// core/webcodecsFrame.js - WebCodecs 截帧：mp4 解封装 + VideoDecoder 解码单帧 + OffscreenCanvas 出图
import { locateKeyframeInMp4 } from './mp4.js'

/**
 * 用 WebCodecs 从视频文件截取一帧（默认 ~2s 处的关键帧）。
 * 支持可选 16:9 比例参数供扩展同时输出双比例封面。
 */
export async function captureFrameWithWebCodecs(file, atSeconds = 2, timeoutMs = 15000, ratio = '4:3') {
  if (typeof window === 'undefined' || !('VideoDecoder' in window) || !('EncodedVideoChunk' in window)) {
    throw new Error('浏览器不支持 WebCodecs')
  }
  if (typeof OffscreenCanvas === 'undefined') {
    throw new Error('浏览器不支持 OffscreenCanvas')
  }

  const info = await locateKeyframeInMp4(file, atSeconds)
  const config = { codec: info.codec, description: info.description, optimizeForLatency: true }
  if (info.width) config.codedWidth = info.width
  if (info.height) config.codedHeight = info.height

  let support
  try {
    support = await VideoDecoder.isConfigSupported(config)
  } catch (e) {
    throw new Error(`解码配置无法识别(${info.codec}): ${e.message}`)
  }
  if (!support || !support.supported) {
    throw new Error(`浏览器不支持该视频编码(${info.codec})`)
  }

  const frame = await decodeOneFrame(config, info.sampleBuffer, info.timestampUs, timeoutMs)
  try {
    return await drawFrameToJpeg(frame, ratio)
  } finally {
    frame.close()
  }
}

/** 解码单个关键帧样本：error / 同步异常 / 超时 / flush 无输出都确保 close decoder */
function decodeOneFrame(config, data, timestampUs, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false
    let decoder = null
    const closeDecoder = () => {
      try {
        if (decoder && decoder.state !== 'closed') decoder.close()
      } catch (e) { /* 忽略 */ }
    }
    const fail = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      closeDecoder()
      reject(err)
    }
    const timer = setTimeout(() => fail(new Error('WebCodecs 解码超时')), timeoutMs)

    try {
      decoder = new VideoDecoder({
        output: (frame) => {
          if (settled) { frame.close(); return }
          settled = true
          clearTimeout(timer)
          resolve(frame)
          // 异步关闭，避免在 output 回调内同步 close 触发状态异常
          setTimeout(() => { try { decoder.close() } catch (e) { /* 忽略 */ } }, 0)
        },
        error: (e) => {
          fail(new Error(`解码失败: ${(e && e.message) || e}`))
        },
      })
      decoder.configure(config)
      decoder.decode(new EncodedVideoChunk({ type: 'key', timestamp: timestampUs, data }))
      decoder.flush().then(() => {
        // flush 完成仍无 output 也未 error：立即失败结算，不再干等 15s 超时
        if (!settled) fail(new Error('解码结束但未产出任何视频帧'))
      }).catch((e) => {
        if (!settled) fail(new Error(`flush 失败: ${(e && e.message) || e}`))
      })
    } catch (e) {
      fail(new Error(`解码启动失败: ${e.message}`))
    }
  })
}

/** VideoFrame → 指定比例居中裁剪 → JPEG Blob（支持 4:3 与 16:9） */
async function drawFrameToJpeg(frame, ratio = '4:3') {
  const vw = frame.displayWidth || frame.codedWidth
  const vh = frame.displayHeight || frame.codedHeight
  if (!vw || !vh) throw new Error('解码帧尺寸无效')

  const targetRatio = ratio === '16:9' ? 16 / 9 : 4 / 3
  const videoRatio = vw / vh
  let sx, sy, sw, sh
  if (videoRatio > targetRatio) {
    sh = vh
    sw = vh * targetRatio
    sx = (vw - sw) / 2
    sy = 0
  } else {
    sw = vw
    sh = vw / targetRatio
    sx = 0
    sy = (vh - sh) / 2
  }

  const canvas = new OffscreenCanvas(Math.round(sw), Math.round(sh))
  const ctx = canvas.getContext('2d')
  ctx.drawImage(frame, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height)
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 })
  if (!blob) throw new Error('JPEG 编码失败')
  return blob
}
