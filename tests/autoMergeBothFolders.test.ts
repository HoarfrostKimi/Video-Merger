import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ScanGroup } from '../src/main/scanUtils'

/**
 * 定时自动合并必须同时扫描 inputFolder 与 inputFolder2。
 * 回归背景：runAutoMerge 只扫了目录1（D:\抖音），B 站录制（D:\Bilibili，目录2）
 * 的场次永远不参与自动合并/投稿。
 */

const mockPerformScan = vi.fn()
const mockMergeVideos = vi.fn()
const mockLoadConfig = vi.fn()
const mockIsSessionMerged = vi.fn()

vi.mock('../src/main/config', () => ({ loadConfig: () => mockLoadConfig() }))
vi.mock('../src/main/scan', () => ({ performScan: (...args: any[]) => mockPerformScan(...args) }))
vi.mock('../src/main/ffmpeg', () => ({ mergeVideos: (...args: any[]) => mockMergeVideos(...args) }))
vi.mock('../src/main/mergedFiles', () => ({
  isSessionMerged: (...args: any[]) => mockIsSessionMerged(...args)
}))
vi.mock('fs', () => ({ existsSync: () => false }))

const { runAutoMerge } = await import('../src/main/autoMerge')

function group(key: string, overrides: Partial<ScanGroup> = {}): ScanGroup {
  return {
    key,
    folderName: `2026-12-15 10:00 ${key}`,
    folderPath: 'D:/rec',
    fileCount: 1,
    totalSize: 100,
    files: [{ name: `${key}.flv`, path: `D:/rec/${key}.flv`, size: 100, modifiedAt: 'x' }],
    date: '2026-12-15',
    title: key,
    lastTimestamp: 1797326731000,
    startTimestamp: 1797321327000,
    ...overrides
  }
}

function baseConfig(overrides: Record<string, any> = {}): Record<string, any> {
  return {
    inputFolder: 'D:/抖音',
    inputFolder2: 'D:/Bilibili',
    outputFolder: 'D:/out',
    maxIntervalHours: 2.5,
    autoMergeEnabled: true,
    autoMergeUpload: true,
    hiddenFolderKeys: [],
    mergedSessions: [],
    ...overrides
  }
}

describe('runAutoMerge 双目录扫描', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 16, 6, 0, 0))
    mockIsSessionMerged.mockReturnValue(false)
    mockMergeVideos.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('目录2（B站）昨天的场次会被合并并投稿', async () => {
    mockLoadConfig.mockReturnValue(baseConfig())
    mockPerformScan.mockImplementation(async (folder: string) => ({
      rootPath: folder,
      folders: folder === 'D:/Bilibili' ? [group('【3D放松】')] : []
    }))
    const deps = {
      recordMergedSessionFromPaths: vi.fn(),
      uploadMergedFiles: vi.fn().mockResolvedValue({ fileUrls: [] })
    }

    await runAutoMerge(deps)

    expect(mockPerformScan).toHaveBeenCalledTimes(2)
    expect(mockPerformScan.mock.calls.map((c) => c[0])).toEqual(['D:/抖音', 'D:/Bilibili'])
    expect(mockMergeVideos).toHaveBeenCalledTimes(1)
    const outPath = mockMergeVideos.mock.calls[0][1] as string
    expect(outPath.replace(/\\/g, '/')).toContain('D:/out/【3D放松】_2026-12-15_')
    expect(deps.recordMergedSessionFromPaths).toHaveBeenCalledWith(['D:/rec/【3D放松】.flv'])
    expect(deps.uploadMergedFiles).toHaveBeenCalledWith([outPath])
  })

  it('目录2 未配置时不重复扫描同一目录', async () => {
    mockLoadConfig.mockReturnValue(baseConfig({ inputFolder2: undefined }))
    mockPerformScan.mockResolvedValue({ rootPath: 'D:/抖音', folders: [] })
    const deps = {
      recordMergedSessionFromPaths: vi.fn(),
      uploadMergedFiles: vi.fn().mockResolvedValue({ fileUrls: [] })
    }

    await runAutoMerge(deps)

    expect(mockPerformScan).toHaveBeenCalledTimes(1)
    expect(mockMergeVideos).not.toHaveBeenCalled()
    expect(deps.uploadMergedFiles).not.toHaveBeenCalled()
  })
})
