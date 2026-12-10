import { describe, it, expect } from 'vitest'

/**
 * 测试「录制中」过滤逻辑
 * 对应 src/main/index.ts 中 performScan 的 isRecording 判定
 *
 * 旧逻辑（bug）：组内只要有 _PART00X 文件就整组隐藏 → 录制结束后 PART 文件仍留在目录，
 * 这场直播永远扫不到。
 * 新逻辑：含 PART 文件 且 组内最新文件在最近 10 分钟内还在被写入，才算录制中。
 */

const RECORDING_IDLE_MS = 10 * 60 * 1000

interface FlvFile {
  name: string
  modifiedAt: string
  mtimeMs: number
}

function isRecording(group: { files: FlvFile[] }, now = Date.now()): boolean {
  const hasPartFile = group.files.some((f) => /_PART\d+/i.test(f.name))
  if (!hasPartFile) return false
  return group.files.some((f) => {
    const mtime = typeof f.mtimeMs === 'number' ? f.mtimeMs : Date.parse(f.modifiedAt)
    return Number.isFinite(mtime) && now - mtime < RECORDING_IDLE_MS
  })
}

function makeFile(name: string, mtimeMs: number): FlvFile {
  return { name, modifiedAt: new Date(mtimeMs).toISOString(), mtimeMs }
}

function getPartIndex(fileName: string): number {
  const m = fileName.match(/_PART(\d+)/i)
  return m ? parseInt(m[1], 10) : 0
}

describe('录制中过滤', () => {
  const now = new Date('2026-12-05T19:56:00').getTime()

  it('无 PART 文件 - 不算录制中，正常显示', () => {
    const group = { files: [makeFile('2026-12-05 17-20-47-739 95老阿姨.flv', now - 1000)] }
    expect(isRecording(group, now)).toBe(false)
  })

  it('含 PART 文件但早已停止写入 - 不算录制中，正常显示（修复的核心场景）', () => {
    const group = {
      files: [
        makeFile('2026-12-05 17-20-47-739 95老阿姨.flv', now - 2 * 60 * 60 * 1000),
        makeFile('2026-12-05 17-20-47-739 95老阿姨_PART001.flv', now - 60 * 60 * 1000)
      ]
    }
    expect(isRecording(group, now)).toBe(false)
  })

  it('含 PART 文件且最近仍在写入 - 判定为录制中，隐藏', () => {
    const group = {
      files: [
        makeFile('2026-12-05 17-20-47-739 95老阿姨.flv', now - 30 * 60 * 1000),
        makeFile('2026-12-05 17-20-47-739 95老阿姨_PART001.flv', now - 30 * 1000)
      ]
    }
    expect(isRecording(group, now)).toBe(true)
  })

  it('主文件刚写入（无 PART） - 不算录制中', () => {
    const group = { files: [makeFile('2026-12-05 17-20-47-739 95老阿姨.flv', now - 5 * 1000)] }
    expect(isRecording(group, now)).toBe(false)
  })

  it('刚好超过 10 分钟无写入 - 视为录制结束', () => {
    const group = {
      files: [makeFile('2026-12-05 17-20-47-739 95老阿姨_PART001.flv', now - RECORDING_IDLE_MS - 1000)]
    }
    expect(isRecording(group, now)).toBe(false)
  })

  it('缺少 mtimeMs 时回退解析 modifiedAt', () => {
    const mtime = now - 60 * 1000
    const file = { name: 'x_PART001.flv', modifiedAt: new Date(mtime).toISOString() } as FlvFile
    expect(isRecording({ files: [file] }, now)).toBe(true)
  })

  it('mtimeMs 非法时不会误判为录制中', () => {
    const file = { name: 'x_PART001.flv', modifiedAt: 'invalid', mtimeMs: NaN }
    expect(isRecording({ files: [file] }, now)).toBe(false)
  })
})

describe('PART 排序', () => {
  it('主文件排在 PART001 之前', () => {
    const names = [
      '2026-12-05 17-20-47-739 95老阿姨_PART002.flv',
      '2026-12-05 17-20-47-739 95老阿姨_PART001.flv',
      '2026-12-05 17-20-47-739 95老阿姨.flv'
    ]
    names.sort((a, b) => getPartIndex(a) - getPartIndex(b))
    expect(names).toEqual([
      '2026-12-05 17-20-47-739 95老阿姨.flv',
      '2026-12-05 17-20-47-739 95老阿姨_PART001.flv',
      '2026-12-05 17-20-47-739 95老阿姨_PART002.flv'
    ])
  })

  it('PART010 排在 PART009 之后（按数字而非字符串）', () => {
    expect(getPartIndex('a_PART009.flv')).toBeLessThan(getPartIndex('a_PART010.flv'))
  })
})
