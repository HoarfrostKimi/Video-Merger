// SettingsPanel.tsx - 原生录播设置：录制引擎可编辑设置、引擎实时指标、活动 HLS 会话、录制目录、转码工具与当前服务端口
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Button, Input, Modal, Select, Spin, Switch, message } from 'antd'
import {
  CloseCircleOutlined,
  DashboardOutlined,
  FolderOpenOutlined,
  GlobalOutlined,
  QrcodeOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SaveOutlined,
  SettingOutlined,
  ToolOutlined,
  UndoOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons'
import {
  RECORDER_DEFAULTS,
  sanitizeRecorderConfig,
  type RecorderConfig,
  type RecorderEngineType,
  type RecorderPlatformConfig,
} from '../../../../shared/recorderConfig'
import {
  BILI_FORMAT_OPTIONS,
  BILI_QUALITY_OPTIONS,
  CHECK_INTERVAL_OPTIONS,
  DOUYIN_QUALITY_OPTIONS,
  DOUYU_QUALITY_OPTIONS,
  HUYA_FORMAT_OPTIONS,
  HUYA_QUALITY_OPTIONS,
  MAX_CONCURRENT_OPTIONS,
  MAX_THREAD_OPTIONS,
  MIN_FREE_DISK_OPTIONS,
  QUALITY_RETRY_OPTIONS,
  SEGMENT_OPTIONS,
  TIKTOK_QUALITY_OPTIONS,
  withCurrentOption,
  type PresetOption,
} from './recorderSettingOptions'
import {
  formatApiError,
  formatBytes,
  formatDateTime,
  formatDuration,
  recRequest,
  type RecordingCacheInfo,
  type RecordingConfig,
  type RecordingEngineMetrics,
  type RecordingHlsSession,
} from './recordingApi'

interface SettingsPanelProps {
  baseUrl: string
  port: number
}

type PlatformKey = 'bilibili' | 'douyin' | 'huya' | 'douyu' | 'xhs' | 'tiktok'

/** Cookie 脱敏占位符：读回时非空一律显示为 ***；保存时 *** = 沿用已有、空串 = 删除、新值 = 覆盖 */
const COOKIE_MASK = '***'

const RECORDER_TYPE_OPTIONS: Array<{ value: RecorderEngineType; label: string }> = [
  { value: 'auto', label: '自动（auto）' },
  { value: 'bililive', label: 'BililiveRecorder（推荐，B站更稳）' },
  { value: 'ffmpeg', label: 'FFmpeg' },
  { value: 'mesio', label: 'Mesio' },
]

const VIDEO_FORMAT_OPTIONS: Array<{ value: RecorderConfig['videoFormat']; label: string }> = [
  { value: 'auto', label: 'auto（自动）' },
  { value: 'flv', label: 'flv' },
  { value: 'ts', label: 'ts' },
  { value: 'm4s', label: 'm4s' },
  { value: 'mp4', label: 'mp4' },
  { value: 'mkv', label: 'mkv' },
]

const DEBUG_LEVEL_OPTIONS: Array<{ value: RecorderConfig['debugLevel']; label: string }> = [
  { value: 'none', label: 'none（关闭）' },
  { value: 'basic', label: 'basic（基础）' },
  { value: 'verbose', label: 'verbose（详细）' },
]

const BILI_CODEC_OPTIONS = [
  { value: 'auto', label: 'auto' },
  { value: 'avc', label: 'avc（H.264）' },
  { value: 'hevc', label: 'hevc（H.265）' },
]

const DOUYU_CODEC_OPTIONS = [
  { value: 'auto', label: 'auto' },
  { value: 'h264', label: 'h264' },
  { value: 'hevc', label: 'hevc' },
]

const TIKTOK_CODEC_OPTIONS = [
  { value: 'auto', label: 'auto' },
  { value: 'hevc', label: 'hevc' },
  { value: 'h264', label: 'h264' },
]

function maskPlatform(platform: RecorderPlatformConfig): RecorderPlatformConfig {
  // 没有 cookie 字段的平台（如虎牙）保持原样，避免凭空多出空键
  if (platform.cookie === undefined) return { ...platform }
  return { ...platform, cookie: platform.cookie ? COOKIE_MASK : '' }
}

/** 表单与基线的统一脱敏：任何非空 Cookie 只保留占位符，明文绝不进入渲染层状态 */
function maskRecorderCookies(cfg: RecorderConfig): RecorderConfig {
  return {
    ...cfg,
    bilibili: maskPlatform(cfg.bilibili),
    douyin: maskPlatform(cfg.douyin),
    huya: maskPlatform(cfg.huya),
    douyu: maskPlatform(cfg.douyu),
    xhs: maskPlatform(cfg.xhs),
    tiktok: maskPlatform(cfg.tiktok),
  }
}

/** 规范化并脱敏读回的 recorder 配置（缺字段用默认值补齐，数值钳制到安全范围） */
function normalizeRecorder(raw: unknown): RecorderConfig {
  return maskRecorderCookies(sanitizeRecorderConfig(raw))
}

async function readRecorderConfig(): Promise<RecorderConfig> {
  if (!window.api || typeof window.api.loadConfig !== 'function') {
    throw new Error('当前环境不支持读取配置')
  }
  const cfg = (await window.api.loadConfig()) as unknown as { recorder?: unknown }
  return normalizeRecorder(cfg?.recorder)
}

function updatePlatform(prev: RecorderConfig, key: PlatformKey, patch: Partial<RecorderPlatformConfig>): RecorderConfig {
  switch (key) {
    case 'bilibili':
      return { ...prev, bilibili: { ...prev.bilibili, ...patch } }
    case 'douyin':
      return { ...prev, douyin: { ...prev.douyin, ...patch } }
    case 'huya':
      return { ...prev, huya: { ...prev.huya, ...patch } }
    case 'douyu':
      return { ...prev, douyu: { ...prev.douyu, ...patch } }
    case 'xhs':
      return { ...prev, xhs: { ...prev.xhs, ...patch } }
    case 'tiktok':
      return { ...prev, tiktok: { ...prev.tiktok, ...patch } }
    default:
      return prev
  }
}

function formatMB(value?: number): string {
  return typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(1)} MB` : '—'
}

function formatMs(value?: number): string {
  return typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(1)} ms` : '—'
}

function formatUptime(uptimeMs?: number): string {
  if (typeof uptimeMs !== 'number' || !Number.isFinite(uptimeMs) || uptimeMs < 0) return '—'
  return formatDuration(Math.floor(uptimeMs / 1000))
}

interface SetRowProps {
  label: string
  hint?: string
  wide?: boolean
  children: ReactNode
}

/** 设置表单行：标签在上、控件在下，提示小字跟在控件下面 */
function SetRow({ label, hint, wide, children }: SetRowProps): JSX.Element {
  return (
    <div className={`vm-rec-set-row${wide ? ' is-wide' : ''}`}>
      <span className="vm-rec-set-row-label">{label}</span>
      <div className="vm-rec-set-control">{children}</div>
      {hint ? <span className="vm-rec-set-hint">{hint}</span> : null}
    </div>
  )
}

interface SetFieldProps {
  label: string
  wide?: boolean
  children: ReactNode
}

/** 平台卡片里的紧凑字段（标签在上、控件在下） */
function SetField({ label, wide, children }: SetFieldProps): JSX.Element {
  return (
    <div className={`vm-rec-set-field${wide ? ' is-wide' : ''}`}>
      <span className="vm-rec-set-field-label">{label}</span>
      {children}
    </div>
  )
}

interface PresetSelectProps {
  label: string
  value: string | number
  options: Array<PresetOption<string | number>>
  onChange: (value: string | number) => void
  /** 当前值不在预设里时，「当前设置：…」里展示的文字 */
  describe?: (value: string | number) => string
}

/** 下拉选择的设置项：只给人类可读的选项，当前值不在预设里时补一项「当前设置」避免旧配置被吞 */
function PresetSelect({ label, value, options, onChange, describe }: PresetSelectProps): JSX.Element {
  return (
    <Select
      aria-label={label}
      value={value}
      options={withCurrentOption(options, value, describe)}
      onChange={(v: string | number) => onChange(v)}
      style={{ width: '100%' }}
    />
  )
}

const PLATFORM_LABELS: Record<PlatformKey, string> = {
  bilibili: '哔哩哔哩',
  douyin: '抖音',
  huya: '虎牙',
  douyu: '斗鱼',
  xhs: '小红书',
  tiktok: 'TikTok',
}

interface CookieFieldProps {
  ariaLabel: string
  platformLabel: string
  value: string
  onChange: (value: string) => void
  onScan: () => void
}

/** 平台登录 Cookie：手填或点「扫码登录」在内置登录窗口登录后自动回填 */
function CookieField({ ariaLabel, platformLabel, value, onChange, onScan }: CookieFieldProps): JSX.Element {
  return (
    <div className="vm-rec-cookie-row">
      <Input.Password
        aria-label={ariaLabel}
        autoComplete="off"
        value={value}
        placeholder="未配置；粘贴浏览器里的 Cookie，或点右侧扫码登录"
        onChange={(e) => onChange(e.target.value)}
      />
      <Button
        icon={<QrcodeOutlined />}
        aria-label={`${platformLabel} 扫码登录`}
        title={`打开${platformLabel}登录页，用手机 App 扫码自动获取 Cookie`}
        onClick={onScan}
      >
        扫码登录
      </Button>
    </div>
  )
}

function SettingsPanel({ baseUrl, port }: SettingsPanelProps): JSX.Element {
  const [config, setConfig] = useState<RecordingConfig | null>(null)
  const [sessions, setSessions] = useState<RecordingHlsSession[]>([])
  const [metrics, setMetrics] = useState<RecordingEngineMetrics | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [stoppingKey, setStoppingKey] = useState<string | null>(null)

  // 录制引擎设置表单：只在首次加载 / 手动重新读取 / 保存成功后同步初值，
  // 5 秒轮询只刷新只读信息（服务配置、HLS 会话、引擎指标），绝不覆盖用户正在编辑的表单。
  const [form, setForm] = useState<RecorderConfig | null>(null)
  const [baseline, setBaseline] = useState<RecorderConfig | null>(null)
  const [recorderLoading, setRecorderLoading] = useState(true)
  const [recorderError, setRecorderError] = useState('')
  const [saving, setSaving] = useState(false)
  const [cacheInfo, setCacheInfo] = useState<RecordingCacheInfo | null>(null)
  const [cacheForm, setCacheForm] = useState<RecordingCacheInfo['settings'] | null>(null)
  const [cacheBaseline, setCacheBaseline] = useState<RecordingCacheInfo['settings'] | null>(null)
  const [savingCache, setSavingCache] = useState(false)
  const [clearingScope, setClearingScope] = useState<string | null>(null)
  const [loginTarget, setLoginTarget] = useState<PlatformKey | null>(null)
  const [loginBusy, setLoginBusy] = useState(false)

  const load = useCallback(async (silent = false): Promise<void> => {
    if (!silent) setLoading(true)
    try {
      const [cfg, hls, engine, cache] = await Promise.all([
        recRequest<RecordingConfig>('/api/config'),
        recRequest<{ list: RecordingHlsSession[] }>('/api/hls').catch(() => ({ list: [] })),
        recRequest<{ metrics: RecordingEngineMetrics | null }>('/api/engine/metrics').catch(() => ({ metrics: null })),
        recRequest<RecordingCacheInfo>('/api/cache').catch(() => null),
      ])
      setConfig(cfg)
      setSessions(hls.list || [])
      setMetrics(engine && engine.metrics ? engine.metrics : null)
      if (cache && cache.usage && cache.settings) {
        setCacheInfo(cache)
        setCacheForm((prev) => prev ?? cache.settings)
        setCacheBaseline((prev) => prev ?? cache.settings)
      }
      setError('')
    } catch (e) {
      if (!silent) setError(formatApiError(e, '读取录播设置失败'))
    } finally {
      setLoading(false)
    }
  }, [])

  const loadRecorder = useCallback(async (): Promise<void> => {
    setRecorderLoading(true)
    try {
      const loaded = await readRecorderConfig()
      setForm(loaded)
      setBaseline(loaded)
      setRecorderError('')
    } catch (e) {
      // 读取失败也给出默认值表单，至少不会卡在加载态；错误提示留在顶部
      const fallback = normalizeRecorder(undefined)
      setForm((prev) => prev ?? fallback)
      setBaseline((prev) => prev ?? fallback)
      setRecorderError(formatApiError(e, '读取录制引擎设置失败'))
    } finally {
      setRecorderLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
    void loadRecorder()
    const timer = window.setInterval(() => { void load(true) }, 5000)
    return () => window.clearInterval(timer)
  }, [load, loadRecorder])

  const dirty = !!form && !!baseline && JSON.stringify(form) !== JSON.stringify(baseline)

  const patchForm = useCallback((patch: Partial<RecorderConfig>): void => {
    setForm((prev) => (prev ? { ...prev, ...patch } : prev))
  }, [])

  const patchPlatform = useCallback((key: PlatformKey, patch: Partial<RecorderPlatformConfig>): void => {
    setForm((prev) => (prev ? updatePlatform(prev, key, patch) : prev))
  }, [])

  const saveRecorder = async (): Promise<void> => {
    if (!form || saving) return
    setSaving(true)
    try {
      // 按主进程同一套规则规范化：数值钳制、空模板回退默认；Cookie 的 *** / 空串 / 新值原样交给主进程拆分
      const nextRecorder = sanitizeRecorderConfig(form)
      await window.api.saveConfig({ recorder: nextRecorder })
      // 保存成功后以脱敏副本作为新基线（新输入的 Cookie 立刻回到 *** 占位）
      const saved = maskRecorderCookies(nextRecorder)
      setForm(saved)
      setBaseline(saved)
      setRecorderError('')
      message.success('录制设置已保存，已通知录制引擎热加载')
    } catch (e) {
      message.error(formatApiError(e, '保存录制设置失败'))
    } finally {
      setSaving(false)
    }
  }

  const resetRecorderForm = (): void => {
    if (baseline) setForm(baseline)
  }

  const cacheDirty = !!cacheForm && !!cacheBaseline && JSON.stringify(cacheForm) !== JSON.stringify(cacheBaseline)

  const updateCacheForm = (patch: Partial<RecordingCacheInfo['settings']>): void => {
    setCacheForm((prev) => (prev ? { ...prev, ...patch } : prev))
  }

  const saveCacheSettings = async (): Promise<void> => {
    if (!cacheForm || savingCache) return
    setSavingCache(true)
    try {
      const res = await recRequest<{ ok: boolean; settings: RecordingCacheInfo['settings'] }>('/api/cache', {
        method: 'PUT',
        body: cacheForm,
      })
      setCacheForm(res.settings)
      setCacheBaseline(res.settings)
      void load(true)
      message.success('回放与缓存设置已保存')
    } catch (e) {
      message.error(formatApiError(e, '保存回放设置失败'))
    } finally {
      setSavingCache(false)
    }
  }

  const clearPreviewCache = async (scope: 'mp4' | 'thumbs' | 'hls' | 'all'): Promise<void> => {
    if (clearingScope) return
    setClearingScope(scope)
    try {
      const res = await recRequest<{ ok: boolean; removedCount: number; removedBytes: number }>('/api/cache/clear', {
        method: 'POST',
        body: { scope },
      })
      void load(true)
      message.success(`已清理 ${res.removedCount} 个预览缓存文件（${formatBytes(res.removedBytes)}）`)
    } catch (e) {
      message.error(formatApiError(e, '清理预览缓存失败'))
    } finally {
      setClearingScope(null)
    }
  }

  // 扫码登录：在独立登录窗口登录后，把该平台的 Cookie 回填到表单（保存设置后才写入配置）
  const openScanLogin = async (key: PlatformKey): Promise<void> => {
    if (!window.api?.startPlatformLogin) {
      message.warning('当前版本不支持扫码登录')
      return
    }
    try {
      await window.api.startPlatformLogin(key)
      setLoginTarget(key)
    } catch (e) {
      message.error(formatApiError(e, '打开登录窗口失败'))
    }
  }

  const cancelScanLogin = (): void => {
    const key = loginTarget
    setLoginTarget(null)
    if (key) void window.api?.cancelPlatformLogin?.(key).catch(() => undefined)
  }

  const collectScanCookie = async (): Promise<void> => {
    const key = loginTarget
    if (!key || loginBusy) return
    setLoginBusy(true)
    try {
      const res = await window.api.finishPlatformLogin(key)
      if (!res || res.ok === false || !res.cookie) {
        message.warning(res?.message || '还没有读到登录 Cookie，请先在登录窗口完成扫码登录')
        return
      }
      patchPlatform(key, { cookie: res.cookie })
      setLoginTarget(null)
      if (res.missing && res.missing.length > 0) {
        message.warning('已获取 Cookie，但没检测到常见登录标记，请确认登录成功并保存后验证；无效可再扫一次')
      } else {
        message.success(`已获取${PLATFORM_LABELS[key]}登录 Cookie，点「保存设置」后生效`)
      }
    } catch (e) {
      message.error(formatApiError(e, '获取登录 Cookie 失败'))
    } finally {
      setLoginBusy(false)
    }
  }

  const chooseSaveFolder = async (): Promise<void> => {
    if (!window.api || typeof window.api.selectFolder !== 'function') return
    try {
      // autoSave=false：只把选到的目录填进表单，点「保存设置」后才落盘
      const folder = await window.api.selectFolder(false)
      if (folder) patchForm({ savePath: folder })
    } catch {
      /* 取消选择目录：保持原值不变 */
    }
  }

  const stopSession = async (session: RecordingHlsSession): Promise<void> => {
    setStoppingKey(session.key)
    try {
      await recRequest(`/api/hls/${encodeURIComponent(session.key)}/stop`, { method: 'POST' })
      message.success('已停止这路临时推流')
      await load(true)
    } catch (e) {
      message.error(formatApiError(e, '停止会话失败'))
    } finally {
      setStoppingKey(null)
    }
  }

  if ((loading && !config) || !form) {
    return <div className="vm-rec-loading"><Spin /><span>正在读取录播设置…</span></div>
  }

  const topError = error || recorderError

  return (
    <div className="vm-rec-panel vm-rec-settings">
      {topError && (
        <div className="vm-rec-inline-alert is-error">
          <span>{topError}</span>
          <Button size="small" onClick={() => { void load(); void loadRecorder() }}>重试</Button>
        </div>
      )}

      <div className="vm-rec-settings-grid">
        <section className="vm-rec-settings-card is-wide">
          <div className="vm-rec-settings-head">
            <span className="vm-rec-settings-icon"><SettingOutlined /></span>
            <div>
              <h3>录制基础设置</h3>
              <p>总开关、录制引擎、保存目录与文件名模板；保存后立即通知后台录制引擎热加载</p>
            </div>
            <Button
              size="small"
              icon={<ReloadOutlined />}
              loading={recorderLoading}
              disabled={dirty || recorderLoading}
              title={dirty ? '有未保存的修改，先撤销修改再重新读取' : '重新读取已保存的录制设置'}
              onClick={() => { void loadRecorder() }}
            >
              重新读取
            </Button>
          </div>
          <div className="vm-rec-set-grid">
            <SetRow label="自动录制" wide>
              <Switch
                aria-label="自动录制"
                checked={form.autoRecord}
                onChange={(checked) => patchForm({ autoRecord: checked })}
              />
              <span className="vm-rec-set-inline-hint">开播自动检查并录制</span>
            </SetRow>
            <SetRow label="录制引擎" hint="BililiveRecorder 对 B 站更稳；自动会按平台挑选合适的引擎">
              <Select
                aria-label="录制引擎"
                value={form.recorderType}
                options={RECORDER_TYPE_OPTIONS}
                onChange={(value) => patchForm({ recorderType: value })}
                style={{ width: '100%' }}
              />
            </SetRow>
            <SetRow label="录制保存目录" wide hint="留空则沿用第一个输入目录；点「选择」只填入表单，保存设置后才生效">
              <Input
                aria-label="录制保存目录"
                value={form.savePath}
                placeholder="留空则沿用第一个输入目录"
                allowClear
                onChange={(e) => patchForm({ savePath: e.target.value })}
              />
              <Button onClick={() => { void chooseSaveFolder() }}>选择</Button>
            </SetRow>
            <SetRow
              label="文件名模板"
              wide
              hint="可用占位符：{platform} {owner} {title} {year}-{month}-{date} {hour}-{min}-{sec}-{ms}"
            >
              <Input
                aria-label="文件名模板"
                value={form.nameRule}
                placeholder={RECORDER_DEFAULTS.nameRule}
                onChange={(e) => patchForm({ nameRule: e.target.value })}
              />
            </SetRow>
          </div>
        </section>

        <section className="vm-rec-settings-card is-wide">
          <div className="vm-rec-settings-head">
            <span className="vm-rec-settings-icon"><SafetyCertificateOutlined /></span>
            <div>
              <h3>录制参数与保护</h3>
              <p>全部用下拉选项选择，不用记数字；保存后立即通知录制引擎热加载</p>
            </div>
          </div>
          <div className="vm-rec-set-grid">
            <SetRow label="检查间隔" hint="多久检查一次主播是否开播；越短发现开播越快，但请求次数越多">
              <PresetSelect
                label="检查间隔"
                value={form.checkInterval}
                options={CHECK_INTERVAL_OPTIONS}
                onChange={(v) => patchForm({ checkInterval: Number(v) })}
                describe={(v) => `${v} 秒`}
              />
            </SetRow>
            <SetRow label="同时检查线程" hint="同时检查多少个直播间的开播状态；直播间很多时可以选大一些">
              <PresetSelect
                label="同时检查线程"
                value={form.maxThreadCount}
                options={MAX_THREAD_OPTIONS}
                onChange={(v) => patchForm({ maxThreadCount: Number(v) })}
                describe={(v) => `${v} 个`}
              />
            </SetRow>
            <SetRow label="分段时长" hint="录多久切一个新文件；切得越短，录制中断时丢的内容越少">
              <PresetSelect
                label="分段时长"
                value={form.segment}
                options={SEGMENT_OPTIONS}
                onChange={(v) => patchForm({ segment: Number(v) })}
                describe={(v) => Number(v) === 0 ? '不分段' : `${v} 分钟`}
              />
            </SetRow>
            <SetRow label="画质重试" hint="刚开播时平台可能只给低画质；重试若干次仍没有，就改录当前可用的画质">
              <PresetSelect
                label="画质重试"
                value={form.qualityRetry}
                options={QUALITY_RETRY_OPTIONS}
                onChange={(v) => patchForm({ qualityRetry: Number(v) })}
                describe={(v) => (Number(v) < 0 ? '一直重试' : `${v} 次`)}
              />
            </SetRow>
            <SetRow label="最大同时录制数" hint="同时最多录多少个直播间；0 表示不限制">
              <PresetSelect
                label="最大同时录制数"
                value={form.maxConcurrentRecordings}
                options={MAX_CONCURRENT_OPTIONS}
                onChange={(v) => patchForm({ maxConcurrentRecordings: Number(v) })}
                describe={(v) => (Number(v) === 0 ? '不限制' : `${v} 路`)}
              />
            </SetRow>
            <SetRow label="磁盘保护" hint="剩余磁盘空间低于所选值时不再开新录制，避免把磁盘写满">
              <PresetSelect
                label="磁盘保护"
                value={form.minFreeDiskGb}
                options={MIN_FREE_DISK_OPTIONS}
                onChange={(v) => patchForm({ minFreeDiskGb: Number(v) })}
                describe={(v) => (Number(v) === 0 ? '不保护' : `${v} GB`)}
              />
            </SetRow>
            <SetRow label="录制容器格式" hint="auto 会按平台自动挑选容器">
              <Select
                aria-label="录制容器格式"
                value={form.videoFormat}
                options={VIDEO_FORMAT_OPTIONS}
                onChange={(value) => patchForm({ videoFormat: value })}
                style={{ width: '100%' }}
              />
            </SetRow>
            <SetRow label="引擎日志级别" hint="排查录制问题时可临时切到 verbose">
              <Select
                aria-label="引擎日志级别"
                value={form.debugLevel}
                options={DEBUG_LEVEL_OPTIONS}
                onChange={(value) => patchForm({ debugLevel: value })}
                style={{ width: '100%' }}
              />
            </SetRow>
          </div>
        </section>

        <section className="vm-rec-settings-card is-wide">
          <div className="vm-rec-settings-head">
            <span className="vm-rec-settings-icon"><GlobalOutlined /></span>
            <div>
              <h3>平台画质与登录</h3>
              <p>按平台选择画质、格式、编码与登录 Cookie；下拉里带「推荐（默认）」的直接用即可</p>
            </div>
          </div>
          <div className="vm-rec-set-platforms">
            <div className="vm-rec-set-platform">
              <div className="vm-rec-set-platform-head">
                <strong>哔哩哔哩</strong>
                <span>画质 / 格式 / 编码 / 登录 Cookie</span>
              </div>
              <div className="vm-rec-set-platform-fields">
                <SetField label="画质">
                  <PresetSelect
                    label="哔哩哔哩画质"
                    value={Number(form.bilibili.quality ?? 20000)}
                    options={BILI_QUALITY_OPTIONS}
                    onChange={(v) => patchPlatform('bilibili', { quality: Number(v) })}
                    describe={(v) => `画质代码 ${v}`}
                  />
                </SetField>
                <SetField label="格式">
                  <PresetSelect
                    label="哔哩哔哩格式"
                    value={String(form.bilibili.formatName || 'auto')}
                    options={BILI_FORMAT_OPTIONS}
                    onChange={(v) => patchPlatform('bilibili', { formatName: String(v) })}
                    describe={(v) => `格式代码 ${v}`}
                  />
                </SetField>
                <SetField label="编码">
                  <Select
                    aria-label="哔哩哔哩编码"
                    value={form.bilibili.codecName || 'auto'}
                    options={BILI_CODEC_OPTIONS}
                    onChange={(value: string) => patchPlatform('bilibili', { codecName: value })}
                    style={{ width: '100%' }}
                  />
                </SetField>
                <SetField label="登录 Cookie" wide>
                  <CookieField
                    ariaLabel="哔哩哔哩 Cookie"
                    platformLabel="哔哩哔哩"
                    value={String(form.bilibili.cookie ?? '')}
                    onChange={(cookie) => patchPlatform('bilibili', { cookie })}
                    onScan={() => { void openScanLogin('bilibili') }}
                  />
                </SetField>
              </div>
            </div>

            <div className="vm-rec-set-platform">
              <div className="vm-rec-set-platform-head">
                <strong>抖音</strong>
                <span>画质 / 双屏 / 登录 Cookie</span>
              </div>
              <div className="vm-rec-set-platform-fields">
                <SetField label="画质">
                  <PresetSelect
                    label="抖音画质"
                    value={String(form.douyin.quality ?? 'origin')}
                    options={DOUYIN_QUALITY_OPTIONS}
                    onChange={(v) => patchPlatform('douyin', { quality: String(v) })}
                    describe={(v) => `画质代码 ${v}`}
                  />
                </SetField>
                <SetField label="双屏">
                  <div className="vm-rec-set-switch-line">
                    <Switch
                      aria-label="抖音双屏"
                      checked={form.douyin.doubleScreen !== false}
                      onChange={(checked) => patchPlatform('douyin', { doubleScreen: checked })}
                    />
                    <span className="vm-rec-set-inline-hint">双屏直播时同时录两路画面</span>
                  </div>
                </SetField>
                <SetField label="登录 Cookie" wide>
                  <CookieField
                    ariaLabel="抖音 Cookie"
                    platformLabel="抖音"
                    value={String(form.douyin.cookie ?? '')}
                    onChange={(cookie) => patchPlatform('douyin', { cookie })}
                    onScan={() => { void openScanLogin('douyin') }}
                  />
                </SetField>
              </div>
            </div>

            <div className="vm-rec-set-platform">
              <div className="vm-rec-set-platform-head">
                <strong>虎牙</strong>
                <span>画质 / 格式</span>
              </div>
              <div className="vm-rec-set-platform-fields">
                <SetField label="画质">
                  <PresetSelect
                    label="虎牙画质"
                    value={Number(form.huya.quality ?? 0)}
                    options={HUYA_QUALITY_OPTIONS}
                    onChange={(v) => patchPlatform('huya', { quality: Number(v) })}
                    describe={(v) => `画质代码 ${v}`}
                  />
                </SetField>
                <SetField label="格式">
                  <PresetSelect
                    label="虎牙格式"
                    value={String(form.huya.formatName || 'auto')}
                    options={HUYA_FORMAT_OPTIONS}
                    onChange={(v) => patchPlatform('huya', { formatName: String(v) })}
                    describe={(v) => `格式代码 ${v}`}
                  />
                </SetField>
              </div>
            </div>

            <div className="vm-rec-set-platform">
              <div className="vm-rec-set-platform-head">
                <strong>斗鱼</strong>
                <span>画质 / 编码 / 登录 Cookie</span>
              </div>
              <div className="vm-rec-set-platform-fields">
                <SetField label="画质">
                  <PresetSelect
                    label="斗鱼画质"
                    value={Number(form.douyu.quality ?? 0)}
                    options={DOUYU_QUALITY_OPTIONS}
                    onChange={(v) => patchPlatform('douyu', { quality: Number(v) })}
                    describe={(v) => `画质代码 ${v}`}
                  />
                </SetField>
                <SetField label="编码">
                  <Select
                    aria-label="斗鱼编码"
                    value={form.douyu.codecName || 'auto'}
                    options={DOUYU_CODEC_OPTIONS}
                    onChange={(value: string) => patchPlatform('douyu', { codecName: value })}
                    style={{ width: '100%' }}
                  />
                </SetField>
                <SetField label="登录 Cookie" wide>
                  <CookieField
                    ariaLabel="斗鱼 Cookie"
                    platformLabel="斗鱼"
                    value={String(form.douyu.cookie ?? '')}
                    onChange={(cookie) => patchPlatform('douyu', { cookie })}
                    onScan={() => { void openScanLogin('douyu') }}
                  />
                </SetField>
              </div>
            </div>

            <div className="vm-rec-set-platform">
              <div className="vm-rec-set-platform-head">
                <strong>小红书</strong>
                <span>登录 Cookie</span>
              </div>
              <div className="vm-rec-set-platform-fields">
                <SetField label="登录 Cookie" wide>
                  <CookieField
                    ariaLabel="小红书 Cookie"
                    platformLabel="小红书"
                    value={String(form.xhs.cookie ?? '')}
                    onChange={(cookie) => patchPlatform('xhs', { cookie })}
                    onScan={() => { void openScanLogin('xhs') }}
                  />
                </SetField>
              </div>
            </div>

            <div className="vm-rec-set-platform">
              <div className="vm-rec-set-platform-head">
                <strong>TikTok</strong>
                <span>画质 / 编码 / 代理 / 登录 Cookie</span>
              </div>
              <div className="vm-rec-set-platform-fields">
                <SetField label="画质">
                  <PresetSelect
                    label="TikTok 画质"
                    value={String(form.tiktok.quality ?? 'origin')}
                    options={TIKTOK_QUALITY_OPTIONS}
                    onChange={(v) => patchPlatform('tiktok', { quality: String(v) })}
                    describe={(v) => `画质代码 ${v}`}
                  />
                </SetField>
                <SetField label="编码">
                  <Select
                    aria-label="TikTok 编码"
                    value={form.tiktok.codecName || 'auto'}
                    options={TIKTOK_CODEC_OPTIONS}
                    onChange={(value: string) => patchPlatform('tiktok', { codecName: value })}
                    style={{ width: '100%' }}
                  />
                </SetField>
                <SetField label="代理（可选）">
                  <Input
                    aria-label="TikTok 代理"
                    value={String(form.tiktok.proxy ?? '')}
                    placeholder="如 http://127.0.0.1:7890"
                    onChange={(e) => patchPlatform('tiktok', { proxy: e.target.value })}
                  />
                </SetField>
                <SetField label="登录 Cookie" wide>
                  <CookieField
                    ariaLabel="TikTok Cookie"
                    platformLabel="TikTok"
                    value={String(form.tiktok.cookie ?? '')}
                    onChange={(cookie) => patchPlatform('tiktok', { cookie })}
                    onScan={() => { void openScanLogin('tiktok') }}
                  />
                </SetField>
              </div>
            </div>
          </div>
          <div className="vm-rec-settings-note">
            Cookie 说明：已配置显示为 ***，保持不变直接保存；清空后保存即删除；输入新内容保存即覆盖。
          </div>
        </section>

        <section className={`vm-rec-settings-card is-wide vm-rec-set-actions${dirty ? ' is-dirty' : ''}`}>
          <div className="vm-rec-set-actions-copy">
            <strong>{dirty ? '有未保存的修改' : '设置已同步'}</strong>
            <span>保存后会立即通知后台录制引擎热加载，已经开始的录制不会中断。</span>
          </div>
          <div className="vm-rec-set-actions-btns">
            <Button icon={<UndoOutlined />} disabled={!dirty || saving} onClick={resetRecorderForm}>撤销修改</Button>
            <Button
              type="primary"
              icon={<SaveOutlined />}
              loading={saving}
              disabled={!dirty}
              onClick={() => { void saveRecorder() }}
            >
              保存设置
            </Button>
          </div>
        </section>

        <section className="vm-rec-settings-card">
          <div className="vm-rec-settings-head">
            <span className="vm-rec-settings-icon"><DashboardOutlined /></span>
            <div>
              <h3>回放与缓存</h3>
              <p>预览走分段秒开；转封装成品按容量 LRU 回收，清理只删缓存不动录制原片</p>
            </div>
            {cacheInfo && (
              <Button size="small" icon={<ReloadOutlined />} onClick={() => { void load() }}>刷新</Button>
            )}
          </div>
          {cacheInfo ? (
            <>
              <div className="vm-rec-kv-list">
                <div><span>预览缓存占用</span><code>{formatBytes(cacheInfo.usage.totalBytes)}（MP4 {formatBytes(cacheInfo.usage.mp4.bytes)} / 封面 {formatBytes(cacheInfo.usage.thumbs.bytes)} / 临时流 {formatBytes(cacheInfo.usage.hls.bytes)}）</code></div>
                <div><span>缓存位置</span><code title={cacheInfo.cacheDir}>{cacheInfo.cacheDir}</code></div>
              </div>
              {cacheForm && (
                <div className="vm-rec-set-platform-fields" style={{ marginTop: 12 }}>
                  <SetField label="MP4 缓存上限">
                    <PresetSelect
                      label="MP4 缓存上限"
                      value={cacheForm.mp4MaxBytes}
                      options={[
                        { value: 0, label: '不限制' },
                        { value: 5 * 1024 ** 3, label: '5 GB' },
                        { value: 10 * 1024 ** 3, label: '10 GB' },
                        { value: 20 * 1024 ** 3, label: '20 GB（默认）' },
                        { value: 50 * 1024 ** 3, label: '50 GB' },
                        { value: 100 * 1024 ** 3, label: '100 GB' },
                      ]}
                      onChange={(v) => updateCacheForm({ mp4MaxBytes: Number(v) })}
                      describe={(v) => formatBytes(Number(v))}
                    />
                  </SetField>
                  <SetField label="转封装并发">
                    <PresetSelect
                      label="转封装并发"
                      value={cacheForm.remuxConcurrency}
                      options={[1, 2, 3, 4].map((n) => ({ value: n, label: `${n} 路${n === 2 ? '（默认）' : ''}` }))}
                      onChange={(v) => updateCacheForm({ remuxConcurrency: Number(v) })}
                    />
                  </SetField>
                  <SetField label="并行推流上限">
                    <PresetSelect
                      label="并行推流上限"
                      value={cacheForm.hlsMaxSessions}
                      options={[4, 8, 12, 16, 24].map((n) => ({ value: n, label: `${n} 路${n === 12 ? '（默认）' : ''}` }))}
                      onChange={(v) => updateCacheForm({ hlsMaxSessions: Number(v) })}
                    />
                  </SetField>
                </div>
              )}
              <div className="vm-rec-set-actions-btns" style={{ marginTop: 12 }}>
                <Button
                  type="primary"
                  icon={<SaveOutlined />}
                  disabled={!cacheDirty || savingCache}
                  loading={savingCache}
                  onClick={() => { void saveCacheSettings() }}
                >
                  保存回放设置
                </Button>
                <Button
                  danger
                  icon={<UndoOutlined />}
                  loading={clearingScope === 'all'}
                  disabled={!!clearingScope || cacheInfo.usage.totalBytes === 0}
                  onClick={() => { void clearPreviewCache('all') }}
                >
                  一键清理预览缓存
                </Button>
                <Button
                  size="small"
                  loading={clearingScope === 'mp4'}
                  disabled={!!clearingScope || cacheInfo.usage.mp4.count === 0}
                  onClick={() => { void clearPreviewCache('mp4') }}
                >
                  仅清 MP4 成品
                </Button>
              </div>
            </>
          ) : (
            <div className="vm-rec-settings-empty">暂未读取到回放缓存信息</div>
          )}
        </section>

        <section className="vm-rec-settings-card">
          <div className="vm-rec-settings-head">
            <span className="vm-rec-settings-icon"><VideoCameraOutlined /></span>
            <div>
              <h3>本机录播服务</h3>
              <p>只监听回环地址，供视频合并 App 的录播工作区使用</p>
            </div>
            <Button size="small" icon={<ReloadOutlined />} onClick={() => { void load() }}>刷新</Button>
          </div>
          <div className="vm-rec-kv-list">
            <div><span>服务地址</span><code>127.0.0.1:{config?.port || port}</code></div>
            <div><span>并行推流上限</span><code>{config?.hlsLimit ?? '—'} 路</code></div>
            <div><span>录制引擎</span><code>内置无头引擎（后台常驻）</code></div>
          </div>
          <div className="vm-rec-settings-note">
            关闭视频合并 App 只会停掉本页服务与临时预览流，后台录制引擎会继续运行，已经开始的录制不会中断。
          </div>
        </section>

        <section className="vm-rec-settings-card">
          <div className="vm-rec-settings-head">
            <span className="vm-rec-settings-icon"><DashboardOutlined /></span>
            <div>
              <h3>录制引擎状态</h3>
              <p>后台录制引擎进程的实时资源占用与房间计数，每 5 秒自动刷新</p>
            </div>
            {metrics ? <span className="vm-rec-session-count">运行中</span> : null}
          </div>
          {metrics ? (
            <div className="vm-rec-kv-list">
              <div><span>内存占用（RSS）</span><code>{formatMB(metrics.rssMB)}</code></div>
              <div><span>堆内存（Heap）</span><code>{formatMB(metrics.heapUsedMB)}</code></div>
              <div><span>事件循环延迟 p99</span><code>{formatMs(metrics.eventLoopDelayP99Ms)}</code></div>
              <div>
                <span>房间 / 录制中 / 退避</span>
                <code>{metrics.rooms ?? 0} / {metrics.recording ?? 0} / {metrics.backoffRooms ?? 0}</code>
              </div>
              <div><span>历史版本 revision</span><code>{metrics.historyRevision ?? '—'}</code></div>
              <div><span>运行时长</span><code>{formatUptime(metrics.uptimeMs)}</code></div>
            </div>
          ) : (
            <div className="vm-rec-settings-empty">引擎未运行或暂时不可用</div>
          )}
        </section>

        <section className="vm-rec-settings-card">
          <div className="vm-rec-settings-head">
            <span className="vm-rec-settings-icon"><FolderOpenOutlined /></span>
            <div>
              <h3>录制与输出目录</h3>
              <p>沿用工作台的输入/输出目录，不用在录播里再配一遍</p>
            </div>
          </div>
          <div className="vm-rec-kv-list">
            <div>
              <span>录制目录</span>
              <div className="vm-rec-path-list">
                {(config?.recordRoots && config.recordRoots.length > 0)
                  ? config.recordRoots.map((p) => <code key={p} title={p}>{p}</code>)
                  : <em>尚未配置录制目录</em>}
              </div>
            </div>
            <div>
              <span>合并成品目录</span>
              {config?.mergedDir ? <code title={config.mergedDir}>{config.mergedDir}</code> : <em>尚未配置输出目录</em>}
            </div>
          </div>
        </section>

        <section className="vm-rec-settings-card">
          <div className="vm-rec-settings-head">
            <span className="vm-rec-settings-icon"><ToolOutlined /></span>
            <div>
              <h3>转封装与截图工具</h3>
              <p>用于把 FLV 分段临时转成可在页面内预览的 MP4 / HLS</p>
            </div>
          </div>
          <div className="vm-rec-kv-list">
            <div>
              <span>FFmpeg 路径</span>
              {config?.ffmpeg ? <code title={config.ffmpeg}>{config.ffmpeg}</code> : <em>未找到可用路径</em>}
            </div>
            <div><span>当前页面地址</span><code>{baseUrl}</code></div>
          </div>
        </section>

        <section className="vm-rec-settings-card is-wide">
          <div className="vm-rec-settings-head">
            <span className="vm-rec-settings-icon"><VideoCameraOutlined /></span>
            <div>
              <h3>活动推流会话</h3>
              <p>直播预览、跟录预览产生的临时 HLS 流；关闭预览后会自动收掉，也可在这里手动停止</p>
            </div>
            <span className="vm-rec-session-count">{sessions.length} 路</span>
          </div>
          {sessions.length === 0 ? (
            <div className="vm-rec-settings-empty">现在没有正在推流的会话。</div>
          ) : (
            <div className="vm-rec-session-list">
              {sessions.map((session) => (
                <div key={session.key} className="vm-rec-session-item">
                  <span className={`vm-rec-session-state ${session.alive ? 'is-alive' : 'is-ended'}`}>
                    <i className={`vm-rec-dot ${session.alive ? 'is-blue' : 'is-gray'}`} />
                    {session.alive ? '推流中' : '已结束'}
                  </span>
                  <div className="vm-rec-session-copy">
                    <strong title={session.label || session.key}>{session.label || session.key}</strong>
                    <span>
                      {session.kind === 'live' ? '直播预览' : session.kind === 'follow' ? '跟录预览' : '临时推流'}
                      {session.startedAt ? ` · ${formatDateTime(session.startedAt, true)} 开始` : ''}
                    </span>
                  </div>
                  <Button
                    size="small"
                    danger
                    icon={<CloseCircleOutlined />}
                    loading={stoppingKey === session.key}
                    onClick={() => { void stopSession(session) }}
                  >
                    停止
                  </Button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      <Modal
        open={!!loginTarget}
        title={loginTarget ? `${PLATFORM_LABELS[loginTarget]} 扫码登录` : ''}
        onCancel={cancelScanLogin}
        width={440}
        footer={[
          <Button key="cancel" onClick={cancelScanLogin}>取消</Button>,
          <Button
            key="ok"
            type="primary"
            loading={loginBusy}
            onClick={() => { void collectScanCookie() }}
          >
            我已登录，获取 Cookie
          </Button>,
        ]}
      >
        <div className="vm-rec-login-modal">
          <p>
            已打开 <strong>{loginTarget ? PLATFORM_LABELS[loginTarget] : ''}</strong> 的登录窗口。请在窗口中用手机 App 扫码并确认登录，完成后点下方「我已登录，获取 Cookie」。
          </p>
          <p className="vm-rec-login-modal-tip">
            Cookie 只保存在本机录制配置里，获取后记得点「保存设置」才会生效；登录窗口使用独立会话，不会影响你平时浏览器的登录状态。
          </p>
        </div>
      </Modal>
    </div>
  )
}

export default SettingsPanel
