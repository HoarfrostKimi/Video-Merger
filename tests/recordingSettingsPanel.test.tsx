// @vitest-environment jsdom
// 录播设置页真实交互测试：挂载 SettingsPanel，验证录制引擎设置表单加载、Cookie 脱敏显示、
// 字段编辑 → 保存提交完整 RecorderConfig（***=沿用 / 空串=删除 / 新值=覆盖）、选择目录只填表单、以及引擎实时指标展示。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { RECORDER_DEFAULTS, type RecorderConfig } from '../src/shared/recorderConfig'
import type { RecordingEngineMetrics } from '../src/renderer/src/components/recording/recordingApi'
import SettingsPanel from '../src/renderer/src/components/recording/SettingsPanel'
import {
  CHECK_INTERVAL_OPTIONS,
  MAX_CONCURRENT_OPTIONS,
  MAX_THREAD_OPTIONS,
  MIN_FREE_DISK_OPTIONS,
  QUALITY_RETRY_OPTIONS,
  SEGMENT_OPTIONS,
  withCurrentOption,
} from '../src/renderer/src/components/recording/recorderSettingOptions'

/** 打开 antd Select 并点选指定文字的选项 */
async function pickOption(label: string, optionText: string): Promise<void> {
  const combobox = screen.getByRole('combobox', { name: label })
  fireEvent.mouseDown(combobox)
  await waitFor(() => {
    const items = document.querySelectorAll('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')
    expect(items.length).toBeGreaterThan(0)
  })
  const items = Array.from(
    document.querySelectorAll('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')
  )
  const target = items.find((el) => (el.textContent || '').includes(optionText))
  expect(target, `未找到选项：${optionText}`).toBeTruthy()
  fireEvent.click(target as Element)
}

function buildRecorder(): RecorderConfig {
  const base = JSON.parse(JSON.stringify(RECORDER_DEFAULTS)) as RecorderConfig
  base.autoRecord = true
  base.recorderType = 'bililive'
  base.savePath = ''
  base.nameRule = '{platform}/{owner}/{title}'
  base.checkInterval = 20
  base.maxThreadCount = 6
  base.segment = 90
  base.qualityRetry = 2
  base.maxConcurrentRecordings = 16
  base.minFreeDiskGb = 5
  base.videoFormat = 'auto'
  base.debugLevel = 'none'
  base.bilibili = { ...base.bilibili, quality: 20000, formatName: 'auto', codecName: 'auto', cookie: '' }
  base.douyin = { ...base.douyin, quality: 'origin', formatName: 'auto', doubleScreen: true, cookie: '***' }
  base.huya = { ...base.huya, quality: 0, formatName: 'auto', source: 'auto' }
  base.douyu = { ...base.douyu, quality: 0, codecName: 'auto', cookie: '' }
  base.xhs = { ...base.xhs, cookie: '' }
  base.tiktok = { ...base.tiktok, quality: 'origin', codecName: 'hevc', proxy: '', cookie: '***' }
  return base
}

const engineMetrics: RecordingEngineMetrics = {
  ok: true,
  engine: 'video-merger-recorder',
  version: '1.0.0',
  pid: 4321,
  uptimeMs: 123456,
  rssMB: 88.8,
  heapUsedMB: 40.5,
  eventLoopDelayP99Ms: 12.3,
  rooms: 3,
  recording: 1,
  backoffRooms: 0,
  historyRevision: 7,
  historyEpoch: 'test-epoch',
}

interface RecordingApiRequest {
  method?: string
  path: string
  body?: unknown
}

const cacheInfo = {
  cacheDir: 'D:/cache',
  settings: { mp4MaxBytes: 20 * 1024 ** 3, remuxConcurrency: 2, hlsMaxSessions: 12, hlsSegmentSeconds: 3, hlsListSize: 12 },
  usage: {
    mp4: { bytes: 1024, count: 1 },
    thumbs: { bytes: 512, count: 2 },
    hls: { bytes: 0, count: 0 },
    totalBytes: 1536,
  },
}

let saveCalls: Array<Record<string, unknown>> = []
let requestPaths: string[] = []
let cacheRequests: Array<{ method?: string; path: string; body?: unknown }> = []

const loadConfig = vi.fn()
const saveConfig = vi.fn()
const selectFolder = vi.fn()
const requestRecordingApi = vi.fn()

beforeEach(() => {
  saveCalls = []
  requestPaths = []
  cacheRequests = []
  loadConfig.mockReset()
  saveConfig.mockReset()
  selectFolder.mockReset()
  requestRecordingApi.mockReset()

  loadConfig.mockImplementation(async () => ({
    recorder: buildRecorder(),
    controlPassword: '',
    darkMode: false,
  }))
  saveConfig.mockImplementation(async (patch: Record<string, unknown>) => {
    saveCalls.push(patch)
  })
  selectFolder.mockResolvedValue('D:/Recordings')
  requestRecordingApi.mockImplementation(async (payload: RecordingApiRequest) => {
    requestPaths.push(payload.path)
    if (payload.path === '/api/config') {
      return {
        ok: true,
        status: 200,
        data: { port: 43123, recordRoots: ['D:/rec'], mergedDir: 'D:/merged', ffmpeg: 'ffmpeg', hlsLimit: 4 },
      }
    }
    if (payload.path === '/api/hls') return { ok: true, status: 200, data: { list: [] } }
    if (payload.path === '/api/engine/metrics') return { ok: true, status: 200, data: { metrics: engineMetrics } }
    if (payload.path === '/api/cache' || payload.path === '/api/cache/clear') {
      cacheRequests.push(payload)
      if (payload.path === '/api/cache' && payload.method === 'GET') return { ok: true, status: 200, data: cacheInfo }
      return { ok: true, status: 200, data: { ok: true, removedCount: 2, removedBytes: 1536, settings: cacheInfo.settings } }
    }
    return { ok: true, status: 200, data: {} }
  })

  ;(window as unknown as { api: unknown }).api = { loadConfig, saveConfig, selectFolder, requestRecordingApi }
  if (!window.matchMedia) {
    window.matchMedia = (() => ({
      matches: false,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia
  }
})

afterEach(() => cleanup())

describe('SettingsPanel 录制引擎设置', () => {
  it('渲染自动录制开关、保存目录、各平台 Cookie（已配置显示 ***）与引擎实时指标', async () => {
    render(<SettingsPanel baseUrl="http://127.0.0.1:43123" port={43123} />)

    const autoSwitch = await screen.findByRole('switch', { name: '自动录制' })
    expect(autoSwitch.getAttribute('aria-checked')).toBe('true')
    expect(screen.getByText('录制基础设置')).toBeTruthy()
    expect(screen.getByText('录制参数与保护')).toBeTruthy()
    expect(screen.getByText('平台画质与登录')).toBeTruthy()

    const savePathInput = screen.getByLabelText('录制保存目录') as HTMLInputElement
    expect(savePathInput.placeholder).toBe('留空则沿用第一个输入目录')

    // 各平台 Cookie 输入框：空 = 未配置，非空读回一律脱敏为 ***
    const biliCookie = screen.getByLabelText('哔哩哔哩 Cookie') as HTMLInputElement
    expect(biliCookie.type).toBe('password')
    expect(biliCookie.value).toBe('')
    expect((screen.getByLabelText('抖音 Cookie') as HTMLInputElement).value).toBe('***')
    expect((screen.getByLabelText('斗鱼 Cookie') as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText('小红书 Cookie') as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText('TikTok Cookie') as HTMLInputElement).value).toBe('***')

    // 引擎实时指标卡片
    expect(screen.getByText('录制引擎状态')).toBeTruthy()
    expect(screen.getByText('内存占用（RSS）')).toBeTruthy()
    expect(screen.getByText('88.8 MB')).toBeTruthy()
    expect(screen.getByText('40.5 MB')).toBeTruthy()
    expect(screen.getByText('12.3 ms')).toBeTruthy()
    expect(screen.getByText('3 / 1 / 0')).toBeTruthy()
    expect(screen.getByText('2 分 03 秒')).toBeTruthy()
    expect(requestPaths).toContain('/api/engine/metrics')
  })

  it('修改字段后保存：提交完整 RecorderConfig，*** 保持、空串清空、新值覆盖，未修改字段保留', async () => {
    render(<SettingsPanel baseUrl="http://127.0.0.1:43123" port={43123} />)
    const autoSwitch = await screen.findByRole('switch', { name: '自动录制' })

    // 关闭自动录制
    fireEvent.click(autoSwitch)
    await waitFor(() => expect(autoSwitch.getAttribute('aria-checked')).toBe('false'))
    // 修改文件名模板
    fireEvent.change(screen.getByLabelText('文件名模板'), { target: { value: '{owner}/{title}' } })
    // 修改磁盘保护（下拉选项：选「20 GB」）
    await pickOption('磁盘保护', '剩余不足 20 GB 时暂停开录')
    // 清空已配置的抖音 Cookie（*** → 空串 = 删除）
    const douyinCookie = screen.getByLabelText('抖音 Cookie') as HTMLInputElement
    expect(douyinCookie.value).toBe('***')
    fireEvent.change(douyinCookie, { target: { value: '' } })
    // 修改 B 站画质（下拉选项：选「超清 720P」）
    await pickOption('哔哩哔哩画质', '超清 720P')
    // 给小红书写入新 Cookie（新值 = 覆盖）
    fireEvent.change(screen.getByLabelText('小红书 Cookie'), { target: { value: 'web_session=xyz' } })

    expect(screen.getByText('有未保存的修改')).toBeTruthy()
    const saveBtn = screen.getByRole('button', { name: /保存设置/ }) as HTMLButtonElement
    await waitFor(() => expect(saveBtn.disabled).toBe(false))
    fireEvent.click(saveBtn)

    await waitFor(() => expect(saveConfig).toHaveBeenCalledTimes(1))
    expect(saveCalls).toHaveLength(1)
    expect(Object.keys(saveCalls[0])).toEqual(['recorder'])
    const rec = saveCalls[0].recorder as RecorderConfig

    // 已修改字段
    expect(rec.autoRecord).toBe(false)
    expect(rec.nameRule).toBe('{owner}/{title}')
    expect(rec.minFreeDiskGb).toBe(20)
    expect(rec.bilibili.quality).toBe(250)
    // Cookie 三态：清空 = ''，未动 = 保持 ***，新值 = 原样提交
    expect(rec.douyin.cookie).toBe('')
    expect(rec.bilibili.cookie).toBe('')
    expect(rec.tiktok.cookie).toBe('***')
    expect(rec.xhs.cookie).toBe('web_session=xyz')
    // 未修改字段原样保留
    expect(rec.recorderType).toBe('bililive')
    expect(rec.savePath).toBe('')
    expect(rec.checkInterval).toBe(20)
    expect(rec.maxThreadCount).toBe(6)
    expect(rec.segment).toBe(90)
    expect(rec.qualityRetry).toBe(2)
    expect(rec.maxConcurrentRecordings).toBe(16)
    expect(rec.videoFormat).toBe('auto')
    expect(rec.debugLevel).toBe('none')
    expect(rec.waitTime).toBe(RECORDER_DEFAULTS.waitTime)
    expect(rec.recordRetryImmediately).toBe(RECORDER_DEFAULTS.recordRetryImmediately)
    expect(rec.douyin.formatName).toBe('auto')
    expect(rec.douyin.doubleScreen).toBe(true)
    expect(rec.huya.source).toBe('auto')
    expect(rec.douyu.codecName).toBe('auto')
    expect(rec.tiktok.proxy).toBe('')

    // 保存成功后：新写入的 Cookie 立即回到 *** 占位，表单回到干净状态
    await waitFor(() => expect((screen.getByLabelText('小红书 Cookie') as HTMLInputElement).value).toBe('***'))
    expect((screen.getByLabelText('抖音 Cookie') as HTMLInputElement).value).toBe('')
    await waitFor(() => expect((screen.getByRole('button', { name: /保存设置/ }) as HTMLButtonElement).disabled).toBe(true))
  })

  it('设置页全部用选项，不出现需要手填数字的输入框', async () => {
    render(<SettingsPanel baseUrl="http://127.0.0.1:43123" port={43123} />)
    await screen.findByRole('switch', { name: '自动录制' })
    expect(screen.queryAllByRole('spinbutton')).toHaveLength(0)
  })

  it('点「选择」只把目录填进表单，不立即保存', async () => {
    render(<SettingsPanel baseUrl="http://127.0.0.1:43123" port={43123} />)
    await screen.findByRole('switch', { name: '自动录制' })

    fireEvent.click(screen.getByRole('button', { name: /选\s*择/ }))
    await waitFor(() => expect((screen.getByLabelText('录制保存目录') as HTMLInputElement).value).toBe('D:/Recordings'))
    expect(selectFolder).toHaveBeenCalledWith(false)
    expect(saveConfig).not.toHaveBeenCalled()
  })

  it('回放与缓存卡片展示占用、保存受控参数并支持一键清理预览缓存', async () => {
    render(<SettingsPanel baseUrl="http://127.0.0.1:43123" port={43123} />)
    await screen.findByRole('switch', { name: '自动录制' })
    expect(screen.getByText('回放与缓存')).toBeTruthy()
    expect(screen.getByText(/1\.5 KB/)).toBeTruthy()
    expect(requestPaths).toContain('/api/cache')

    await pickOption('MP4 缓存上限', '50 GB')
    const saveBtn = screen.getByRole('button', { name: /保存回放设置/ }) as HTMLButtonElement
    await waitFor(() => expect(saveBtn.disabled).toBe(false))
    fireEvent.click(saveBtn)
    await waitFor(() => expect(cacheRequests.some((r) => r.path === '/api/cache' && r.method === 'PUT' && (r.body as { mp4MaxBytes?: number }).mp4MaxBytes === 50 * 1024 ** 3)).toBe(true))

    fireEvent.click(screen.getByRole('button', { name: /一键清理预览缓存/ }))
    await waitFor(() => expect(cacheRequests.some((r) => r.path === '/api/cache/clear' && r.method === 'POST' && (r.body as { scope?: string }).scope === 'all')).toBe(true))
  })
})

describe('录播设置选项表', () => {
  it('默认值都能在预设选项里找到（下拉不会显示成「当前设置」）', () => {
    const has = (list: Array<{ value: string | number }>, v: string | number): boolean =>
      list.some((o) => String(o.value) === String(v))
    expect(has(CHECK_INTERVAL_OPTIONS, RECORDER_DEFAULTS.checkInterval)).toBe(true)
    expect(has(MAX_THREAD_OPTIONS, RECORDER_DEFAULTS.maxThreadCount)).toBe(true)
    expect(has(SEGMENT_OPTIONS, RECORDER_DEFAULTS.segment)).toBe(true)
    expect(has(QUALITY_RETRY_OPTIONS, RECORDER_DEFAULTS.qualityRetry)).toBe(true)
    expect(has(MAX_CONCURRENT_OPTIONS, RECORDER_DEFAULTS.maxConcurrentRecordings)).toBe(true)
    expect(has(MIN_FREE_DISK_OPTIONS, RECORDER_DEFAULTS.minFreeDiskGb)).toBe(true)
  })

  it('旧配置值不在预设里时补一项「当前设置」，不会悄悄改掉', () => {
    const merged = withCurrentOption(CHECK_INTERVAL_OPTIONS, 15, (v) => `${v} 秒`)
    expect(merged).toHaveLength(CHECK_INTERVAL_OPTIONS.length + 1)
    expect(merged[merged.length - 1]).toEqual({ value: 15, label: '当前设置：15 秒' })
    expect(withCurrentOption(CHECK_INTERVAL_OPTIONS, 20)).toBe(CHECK_INTERVAL_OPTIONS)
  })
})
