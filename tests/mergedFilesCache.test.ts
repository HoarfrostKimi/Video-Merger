import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/**
 * 测试 mergedFiles 模块的缓存机制
 * 对应 src/main/mergedFiles.ts 中的 scanCache、invalidateCache、scanFolder
 */

// mock fs 模块
const mockReaddirSync = vi.fn()
const mockStatSync = vi.fn()
const mockExistsSync = vi.fn()
const mockReaddir = vi.fn()
const mockStat = vi.fn()

vi.mock('fs', () => ({
  readdirSync: (...args: any[]) => mockReaddirSync(...args),
  statSync: (...args: any[]) => mockStatSync(...args),
  existsSync: (...args: any[]) => mockExistsSync(...args)
}))
vi.mock('fs/promises', () => ({
  readdir: (...args: any[]) => mockReaddir(...args),
  stat: (...args: any[]) => mockStat(...args)
}))

// 导入被测模块
const { scanFolder, scanFolderAsync, invalidateCache } = await import('../src/main/mergedFiles')

describe('mergedFiles 缓存 TTL', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    // 每次测试前使缓存失效，确保测试隔离
    invalidateCache()
    // 默认 mock：目录存在
    mockExistsSync.mockReturnValue(true)
    // 默认 mock：目录中有一个 MP4 文件
    mockReaddirSync.mockReturnValue(['test.mp4'])
    mockStatSync.mockReturnValue({ mtimeMs: 1000000 })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('首次 scanFolder 应触发 readdirSync', () => {
    scanFolder('/output')
    expect(mockReaddirSync).toHaveBeenCalledTimes(1)
  })

  it('连续两次 scanFolder 第二次应命中缓存（不触发新的 readdir）', () => {
    scanFolder('/output')
    expect(mockReaddirSync).toHaveBeenCalledTimes(1)

    // 第二次调用应在 TTL 内命中缓存
    scanFolder('/output')
    expect(mockReaddirSync).toHaveBeenCalledTimes(1) // 仍然是 1 次
  })

  it('invalidateCache 后下次 scanFolder 应重新扫描', () => {
    scanFolder('/output')
    expect(mockReaddirSync).toHaveBeenCalledTimes(1)

    // 使缓存失效
    invalidateCache()
    scanFolder('/output')
    expect(mockReaddirSync).toHaveBeenCalledTimes(2)
  })

  it('缓存 TTL 过期后应重新扫描', () => {
    scanFolder('/output')
    expect(mockReaddirSync).toHaveBeenCalledTimes(1)

    // 快进 13 秒（超过 12 秒 TTL）
    vi.advanceTimersByTime(13000)

    scanFolder('/output')
    expect(mockReaddirSync).toHaveBeenCalledTimes(2)
  })

  it('不同路径应独立缓存', () => {
    scanFolder('/output1')
    expect(mockReaddirSync).toHaveBeenCalledTimes(1)

    scanFolder('/output2')
    expect(mockReaddirSync).toHaveBeenCalledTimes(2)

    // 再次访问 output1 应命中缓存
    scanFolder('/output1')
    expect(mockReaddirSync).toHaveBeenCalledTimes(2) // 不变
  })

  it('scanFolder 应只返回 .mp4 文件', () => {
    mockReaddirSync.mockReturnValue(['video1.mp4', 'video2.flv', 'readme.txt', 'video3.MP4'])
    invalidateCache()

    const result = scanFolder('/output')
    // 应包含 video1.mp4 和 video3.MP4（不区分大小写）
    const names = result.map(f => f.name)
    expect(names).toContain('video1.mp4')
    expect(names).toContain('video3.MP4')
    expect(names).not.toContain('video2.flv')
    expect(names).not.toContain('readme.txt')
  })

  it('路径不存在时应返回空数组', () => {
    mockExistsSync.mockReturnValue(false)
    invalidateCache()

    const result = scanFolder('/nonexistent')
    expect(result).toEqual([])
  })
})

describe('scanFolderAsync（异步扫描，与同步版共享缓存语义）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    invalidateCache()
    mockExistsSync.mockReturnValue(true)
    mockReaddir.mockResolvedValue(['test.mp4'])
    mockStat.mockResolvedValue({ mtimeMs: 1000000 })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('首次扫描触发异步 readdir，TTL 内二次调用命中缓存', async () => {
    await scanFolderAsync('/output')
    expect(mockReaddir).toHaveBeenCalledTimes(1)
    await scanFolderAsync('/output')
    expect(mockReaddir).toHaveBeenCalledTimes(1)
  })

  it('invalidateCache 后重新扫描', async () => {
    await scanFolderAsync('/output')
    invalidateCache()
    await scanFolderAsync('/output')
    expect(mockReaddir).toHaveBeenCalledTimes(2)
  })

  it('TTL 过期后重新扫描', async () => {
    await scanFolderAsync('/output')
    vi.advanceTimersByTime(13000)
    await scanFolderAsync('/output')
    expect(mockReaddir).toHaveBeenCalledTimes(2)
  })

  it('只返回 .mp4（大小写不敏感），跳过隐藏临时文件', async () => {
    mockReaddir.mockResolvedValue(['a.mp4', 'b.flv', '.merge-tmp-x.mp4', 'c.MP4'])
    invalidateCache()
    const r = await scanFolderAsync('/output')
    expect(r.map((f) => f.name).sort()).toEqual(['a.mp4', 'c.MP4'])
  })

  it('路径不存在返回空数组', async () => {
    mockExistsSync.mockReturnValue(false)
    invalidateCache()
    expect(await scanFolderAsync('/nonexistent')).toEqual([])
  })

  it('invalidateCache 清空全部目录缓存（修 B12：失效后先访问另一目录不消费掉失效标记）', async () => {
    await scanFolderAsync('/output1')
    await scanFolderAsync('/output2')
    expect(mockReaddir).toHaveBeenCalledTimes(2)

    invalidateCache()
    // 先访问 output2（已缓存目录）再访问 output1，两者都必须重新扫描
    await scanFolderAsync('/output2')
    await scanFolderAsync('/output1')
    expect(mockReaddir).toHaveBeenCalledTimes(4)
  })

  it('与同步版共享缓存：异步扫描后同步调用命中，不再触发 readdirSync', async () => {
    await scanFolderAsync('/output')
    scanFolder('/output')
    expect(mockReaddirSync).not.toHaveBeenCalled()
  })
})
