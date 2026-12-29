import { describe, it, expect } from 'vitest'
import { isGroupRecording, RECORDING_IDLE_MS } from '../src/main/scanUtils'

/**
 * 直接测试真实导出的录制中判定函数（不再在测试里另抄一份实现自测自）。
 * 规则：组内任一文件最近 RECORDING_IDLE_MS（10 分钟）内有写入 → 录制中（不要求 _PART 后缀）；
 * 全部文件超过 10 分钟未写入 → 录制已结束，正常显示可合并。
 */
interface FlvFile {
  name: string
  modifiedAt: string
  mtimeMs?: number
}

function makeFile(name: string, mtimeMs: number): FlvFile {
  return { name, modifiedAt: new Date(mtimeMs).toISOString(), mtimeMs }
}

function getPartIndex(fileName: string): number {
  const m = fileName.match(/_PART(\d+)/i)
  return m ? parseInt(m[1], 10) : 0
}

describe('录制中过滤（真实 isGroupRecording）', () => {
  const now = new Date('2026-12-05T19:56:00').getTime()

  it('无 PART 但主文件近 10 分钟仍在写入 → 判为录制中（修 B13：防首段/单文件录制被误合并半截）', () => {
    const group = { files: [makeFile('2026-12-05 17-20-47-739 95老阿姨.flv', now - 5 * 1000)] }
    expect(isGroupRecording(group.files, now)).toBe(true)
  })

  it('无 PART 且早已停止写入 → 不算录制中，正常显示', () => {
    const group = { files: [makeFile('2026-12-05 17-20-47-739 95老阿姨.flv', now - 30 * 60 * 1000)] }
    expect(isGroupRecording(group.files, now)).toBe(false)
  })

  it('含 PART 文件但早已停止写入 → 不算录制中，正常显示（防旧 bug 永久隐藏 PART）', () => {
    const group = {
      files: [
        makeFile('2026-12-05 17-20-47-739 95老阿姨.flv', now - 2 * 60 * 60 * 1000),
        makeFile('2026-12-05 17-20-47-739 95老阿姨_PART001.flv', now - 60 * 60 * 1000)
      ]
    }
    expect(isGroupRecording(group.files, now)).toBe(false)
  })

  it('含 PART 且最近仍在写入 → 判定为录制中', () => {
    const group = {
      files: [
        makeFile('2026-12-05 17-20-47-739 95老阿姨.flv', now - 30 * 60 * 1000),
        makeFile('2026-12-05 17-20-47-739 95老阿姨_PART001.flv', now - 30 * 1000)
      ]
    }
    expect(isGroupRecording(group.files, now)).toBe(true)
  })

  it('刚好超过 10 分钟无写入 → 视为录制结束', () => {
    const files = [makeFile('x_PART001.flv', now - RECORDING_IDLE_MS - 1000)]
    expect(isGroupRecording(files, now)).toBe(false)
  })

  it('缺少 mtimeMs 时回退解析 modifiedAt；非法时间不误判', () => {
    const mtime = now - 60 * 1000
    expect(isGroupRecording([{ name: 'x.flv', modifiedAt: new Date(mtime).toISOString() }], now)).toBe(true)
    expect(isGroupRecording([{ name: 'x.flv', modifiedAt: 'invalid', mtimeMs: NaN }], now)).toBe(false)
  })
})

describe('PART 排序', () => {
  it('主文件排在 PART001 前，PART009 排在 PART010 前', () => {
    const names = [
      'x_PART002.flv',
      'x_PART010.flv',
      'x.flv',
      'x_PART009.flv',
      'x_PART001.flv'
    ]
    names.sort((a, b) => getPartIndex(a) - getPartIndex(b))
    expect(names).toEqual(['x.flv', 'x_PART001.flv', 'x_PART002.flv', 'x_PART009.flv', 'x_PART010.flv'])
  })
})
