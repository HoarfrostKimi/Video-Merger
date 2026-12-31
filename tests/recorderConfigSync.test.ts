// recorderConfigSync.test.ts - 校验共享配置模型（src/shared/recorderConfig.ts）与录制引擎（recorder-engine/src/config.js）字段/默认值/规范化结果一致
// 引擎侧取自提交入库的构建产物 recorder-engine/build/engine-api.cjs（npm run build:engine / npm run dev 会重建）。
import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { RECORDER_DEFAULTS, sanitizeRecorderConfig } from '../src/shared/recorderConfig'

const require = createRequire(import.meta.url)
const engineApi = require(join(process.cwd(), 'recorder-engine', 'build', 'engine-api.cjs')) as {
  normalizeRecorderConfig: (raw: unknown) => Record<string, unknown>
}

describe('录播配置：共享模型与引擎规范化保持一致', () => {
  it('引擎默认规范化结果与 RECORDER_DEFAULTS 完全一致', () => {
    expect(engineApi.normalizeRecorderConfig({})).toEqual(RECORDER_DEFAULTS)
  })

  it('同一份合法配置在两端规范化结果一致', () => {
    const sample = {
      savePath: 'D://records',
      nameRule: '{platform}/{owner}/{title}',
      autoRecord: false,
      quality: 'high',
      checkInterval: 30,
      maxThreadCount: 8,
      waitTime: 250,
      segment: 60,
      qualityRetry: 1,
      videoFormat: 'ts',
      recorderType: 'ffmpeg',
      maxConcurrentRecordings: 4,
      minFreeDiskGb: 10,
      recordRetryImmediately: false,
      debugLevel: 'basic',
      bilibili: { quality: 8000, formatName: 'flv', codecName: 'avc', uid: '123', useM3U8Proxy: true, checkInterval: 15 },
      douyin: { quality: 'origin', cookieMode: 'all', doubleScreen: false, api: 'md5' },
      huya: { quality: 0, source: 'auto', formatName: 'flv' },
      douyu: { quality: 0, codecName: 'h264', uid: '9' },
      xhs: { cookie: 'a=b' },
      tiktok: { quality: 'origin', codecName: 'hevc', proxy: 'http://127.0.0.1:7890' }
    }
    expect(engineApi.normalizeRecorderConfig(sample)).toEqual(sanitizeRecorderConfig(sample))
  })

  it('引擎未配置 recorderType 时默认值与共享模型一致（不再各自回退到 ffmpeg）', () => {
    const bare = { autoRecord: false }
    expect(engineApi.normalizeRecorderConfig(bare)).toEqual(sanitizeRecorderConfig(bare))
    expect((engineApi.normalizeRecorderConfig(bare) as { recorderType: string }).recorderType).toBe(RECORDER_DEFAULTS.recorderType)
  })
})
