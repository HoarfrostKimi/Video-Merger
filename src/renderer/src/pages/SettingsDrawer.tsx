import { useState, useReducer, useEffect, useRef } from 'react'
import { Drawer, Button, Space, Input, InputNumber, Switch, Typography, Divider, Select, message, Modal, Tag } from 'antd'
import { CONFIG_LIMITS } from '../../../shared/configRules'
import { getErrorMessage } from '../../../shared/errorMessage'

const { Text } = Typography

interface SettingsDrawerProps {
  visible: boolean
  onClose: () => void
  config: AppConfig
  onSave: (config: Partial<AppConfig>) => Promise<void> | void
  darkMode: boolean
}

interface DraftConfig {
  maxIntervalHours: number
  concurrency: number
  autoOpenFolder: boolean
  autoOpenWebsite: boolean
  pluginLinkage: boolean
  autoCloseBrowser: boolean
  autoCloseApp: boolean
  runInBackground: boolean
  controlEnabled: boolean
  controlPort: number
  controlPassword: string
  inputFolder2: string
  autoCleanEnabled: boolean
  autoCleanDays: number
  autoMergeAfterRecord: boolean
  autoMergeEnabled: boolean
  autoMergeTime: string
  autoMergeUpload: boolean
  uploadEngine: 'extension' | 'cdp'
  uploadVisibility: string
}

type DraftAction = { type: 'init'; payload: DraftConfig } | { type: 'update'; key: keyof DraftConfig; value: unknown }

const draftReducer = (state: DraftConfig, action: DraftAction): DraftConfig => {
  switch (action.type) {
    case 'init':
      return { ...action.payload }
    case 'update':
      return { ...state, [action.key]: action.value }
    default:
      return state
  }
}

const initialDraft: DraftConfig = {
  maxIntervalHours: 2.5,
  concurrency: 3,
  autoOpenFolder: true,
  autoOpenWebsite: true,
  pluginLinkage: false,
  autoCloseBrowser: false,
  autoCloseApp: true,
  runInBackground: false,
  controlEnabled: true,
  controlPort: 9820,
  inputFolder2: '',
  controlPassword: '',
  autoCleanEnabled: false,
  autoCleanDays: 7,
  autoMergeAfterRecord: true,
  autoMergeEnabled: false,
  autoMergeTime: '03:00',
  autoMergeUpload: false,
  uploadEngine: 'extension',
  uploadVisibility: '仅自己可见'
}

function buildDraftFromConfig(cfg: AppConfig): DraftConfig {
  return {
    maxIntervalHours: cfg.maxIntervalHours ?? 2.5,
    concurrency: cfg.concurrency ?? 3,
    autoOpenFolder: cfg.autoOpenFolder ?? true,
    autoOpenWebsite: cfg.autoOpenWebsite ?? true,
    pluginLinkage: cfg.pluginLinkage ?? false,
    autoCloseBrowser: cfg.autoCloseBrowser ?? false,
    autoCloseApp: cfg.autoCloseApp ?? true,
    runInBackground: cfg.runInBackground ?? false,
    controlEnabled: cfg.controlEnabled ?? true,
    controlPort: cfg.controlPort ?? 9820,
    inputFolder2: cfg.inputFolder2 ?? '',
    controlPassword: cfg.controlPassword ?? '',
    autoCleanEnabled: cfg.autoCleanEnabled ?? false,
    autoCleanDays: cfg.autoCleanDays ?? 7,
    autoMergeAfterRecord: cfg.autoMergeAfterRecord ?? true,
    autoMergeEnabled: cfg.autoMergeEnabled ?? false,
    autoMergeTime: cfg.autoMergeTime || '03:00',
    autoMergeUpload: cfg.autoMergeUpload ?? false,
    uploadEngine: cfg.uploadEngine === 'cdp' ? 'cdp' : 'extension',
    uploadVisibility: cfg.uploadVisibility || '仅自己可见'
  }
}

function SettingsDrawer({ visible, onClose, config, onSave, darkMode: _darkMode }: SettingsDrawerProps): JSX.Element {
  const [draft, dispatchDraft] = useReducer(draftReducer, initialDraft)
  const [networkIp, setNetworkIp] = useState('')
  const [networkPort, setNetworkPort] = useState(0)
  const [networkListening, setNetworkListening] = useState(false)
  const [saving, setSaving] = useState(false)
  const [buildInfoText, setBuildInfoText] = useState('版本信息读取中...')
  const [exportingDiag, setExportingDiag] = useState(false)

  const handleExportDiagnostics = async (): Promise<void> => {
    if (!window.api?.exportDiagnostics) { message.warning('当前环境不支持导出诊断包'); return }
    setExportingDiag(true)
    try {
      const r = await window.api.exportDiagnostics()
      if (!r.canceled && r.filePath) message.success(`诊断包已导出：${r.filePath}`)
    } catch (e) {
      message.error(`导出失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setExportingDiag(false)
    }
  }
  const baselineRef = useRef<string>(JSON.stringify(initialDraft))

  const configRef = useRef(config)
  configRef.current = config

  useEffect(() => {
    if (!visible) return
    const init = buildDraftFromConfig(configRef.current)
    dispatchDraft({ type: 'init', payload: init })
    baselineRef.current = JSON.stringify(init)
    void fetchNetworkInfo()
    if (window.api?.getBuildInfo) {
      window.api.getBuildInfo().then((b) => {
        const t = b.builtAt && !Number.isNaN(Date.parse(b.builtAt)) ? new Date(b.builtAt).toLocaleString() : b.builtAt
        setBuildInfoText(`当前版本：v${b.version}+${b.commit}（${b.branch}）· 构建时间 ${t} · Electron ${b.electron}`)
      }).catch(() => { setBuildInfoText('版本信息读取失败') })
    }
    const timer = setInterval(() => { void fetchNetworkInfo() }, 3000)
    return () => clearInterval(timer)
  }, [visible])

  useEffect(() => {
    if (!window.api) return
    const unsubscribe = window.api.onConfigUpdated(() => { void fetchNetworkInfo() })
    return unsubscribe
  }, [])

  const fetchNetworkInfo = async (): Promise<void> => {
    if (!window.api) return
    try {
      const info = await window.api.getNetworkInfo()
      setNetworkIp(info.ip || '')
      setNetworkPort(info.port || 0)
      setNetworkListening(!!info.listening)
    } catch {
      setNetworkListening(false)
    }
  }

  const handleClose = (): void => {
    const dirty = JSON.stringify(draft) !== baselineRef.current
    if (!dirty) {
      onClose()
      return
    }
    Modal.confirm({
      title: '放弃未保存的修改？',
      content: '当前设置有未保存的改动，关闭后将丢弃这些修改。',
      okText: '放弃修改',
      cancelText: '继续编辑',
      onOk: () => onClose()
    })
  }

  const handleSave = async (): Promise<void> => {
    setSaving(true)
    try {
      await onSave({ ...draft })
      if (window.api) {
        await window.api.toggleControlServer(draft.controlEnabled, draft.controlPort)
      }
      await fetchNetworkInfo()
      baselineRef.current = JSON.stringify(draft)
      onClose()
      message.success('设置已保存并生效')
    } catch (err) {
      await fetchNetworkInfo()
      message.error(`控制服务更新失败：${getErrorMessage(err, '端口可能被占用')}（配置已尝试写入，请检查端口后重试）`)
    } finally {
      setSaving(false)
    }
  }

  const isNetworkAvailable = !!networkIp && networkIp !== '0.0.0.0' && networkIp !== '127.0.0.1'
  const isCdp = draft.uploadEngine === 'cdp'

  const descStyle: React.CSSProperties = { fontSize: 12, marginTop: 2 }
  const sectionTitleStyle: React.CSSProperties = { fontSize: 13, fontWeight: 600, color: 'var(--color-text-secondary)' }
  const settingRowStyle: React.CSSProperties = {
    display: 'flex', justifyContent: 'space-between', alignItems: 'center',
    padding: '8px 0', borderBottom: '1px solid var(--color-border-base)'
  }
  const labelStyle: React.CSSProperties = { fontSize: 14, flex: 1, minWidth: 0, marginRight: 12 }
  const rightStyle: React.CSSProperties = { flexShrink: 0, display: 'flex', alignItems: 'center', gap: 8 }

  return (
    <Drawer
      title={<span style={{ fontSize: 16 }}>⚙️ 设置</span>}
      open={visible}
      onClose={handleClose}
      width={460}
      footer={
        <div style={{ textAlign: 'right' }}>
          <Space>
            <Button size="large" onClick={handleClose}>取消</Button>
            <Button type="primary" onClick={() => void handleSave()} loading={saving} size="large" style={{ paddingLeft: 28, paddingRight: 28 }}>
              保存设置
            </Button>
          </Space>
        </div>
      }
    >
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        <div style={{ padding: '14px 16px', borderRadius: 10, background: 'var(--color-bg-info)', border: '1px solid var(--color-border-info)' }}>
          <Space style={{ marginBottom: 10 }}>
            <Text strong style={{ fontSize: 14 }}>📱 手机局域网访问</Text>
            <Tag color={networkListening ? 'green' : 'red'}>{networkListening ? '服务监听中' : '服务未监听'}</Tag>
          </Space>
          {networkListening && isNetworkAvailable ? (
            <div>
              <Text copyable style={{ fontSize: 16, color: 'var(--color-success)', fontWeight: 600, wordBreak: 'break-all' }}>
                http://{networkIp}:{networkPort}
              </Text>
              <Text type="secondary" style={{ display: 'block', marginTop: 4, fontSize: 12 }}>
                手机连接同一 WiFi 后访问此地址（服务真实监听状态每 3 秒自动刷新）
              </Text>
            </div>
          ) : (
            <Text type="secondary" style={{ fontSize: 13, display: 'block', marginTop: 6 }}>
              {isNetworkAvailable
                ? '手机控制面板当前未在监听（已关闭或端口被占用未启动成功），请保存正确端口并开启开关'
                : '未检测到局域网连接，请确认电脑已连接网络'}
            </Text>
          )}
        </div>

        <Divider orientation="left" plain style={sectionTitleStyle}>基础设置</Divider>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>同场直播判定间隔</Text>
          <div style={rightStyle}>
            <InputNumber
              value={draft.maxIntervalHours}
              onChange={(v) => dispatchDraft({ type: 'update', key: 'maxIntervalHours', value: typeof v === 'number' ? v : 2.5 })}
              style={{ width: 84 }}
              min={CONFIG_LIMITS.maxIntervalHours.min}
              max={CONFIG_LIMITS.maxIntervalHours.max}
              step={0.5}
              size="small"
            />
            <Text type="secondary" style={{ fontSize: 13 }}>小时</Text>
          </div>
        </div>
        <Text type="secondary" style={{ ...descStyle, marginTop: -4 }}>范围 {CONFIG_LIMITS.maxIntervalHours.min}~{CONFIG_LIMITS.maxIntervalHours.max} 小时，超过视为不同场直播</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>并行合并数</Text>
          <div style={rightStyle}>
            <InputNumber
              value={draft.concurrency}
              onChange={(v) => dispatchDraft({ type: 'update', key: 'concurrency', value: typeof v === 'number' ? v : 3 })}
              style={{ width: 84 }}
              min={CONFIG_LIMITS.concurrency.min}
              max={CONFIG_LIMITS.concurrency.max}
              step={1}
              size="small"
            />
            <Text type="secondary" style={{ fontSize: 13 }}>个</Text>
          </div>
        </div>
        <Text type="secondary" style={{ ...descStyle, marginTop: -4 }}>上限 {CONFIG_LIMITS.concurrency.max} 路（与后端硬上限一致）</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>额外扫描目录</Text>
          <div style={rightStyle}>
            <Input
              value={draft.inputFolder2}
              onChange={(e) => dispatchDraft({ type: 'update', key: 'inputFolder2', value: e.target.value })}
              style={{ width: 220 }}
              placeholder="留空只扫主目录"
              allowClear
              size="small"
            />
            <Button size="small" onClick={async () => {
              if (!window.api) return
              try {
                // autoSave=false：选择目录2时绝不提前覆盖磁盘上的主输入目录
                const folder = await window.api.selectFolder(false)
                dispatchDraft({ type: 'update', key: 'inputFolder2', value: folder })
              } catch { /* 取消选择目录：保持原值不变 */ }
            }}>浏览</Button>
          </div>
        </div>
        <Text type="secondary" style={{ ...descStyle, marginTop: -4 }}>扫描时会同时扫描此目录（可清空）</Text>

        <Divider orientation="left" plain style={sectionTitleStyle}>自动化</Divider>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>合并后自动打开输出文件夹</Text>
          <Switch checked={draft.autoOpenFolder} onChange={(checked) => dispatchDraft({ type: 'update', key: 'autoOpenFolder', value: checked })} checkedChildren="开" unCheckedChildren="关" size="small" />
        </div>
        <Text type="secondary" style={descStyle}>仅首次合并后打开（整个运行周期内一次）</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>合并后自动打开B站投稿页</Text>
          <Switch checked={draft.autoOpenWebsite} onChange={(checked) => dispatchDraft({ type: 'update', key: 'autoOpenWebsite', value: checked })} checkedChildren="开" unCheckedChildren="关" size="small" />
        </div>
        <Text type="secondary" style={descStyle}>仅首次合并后触发（CDP 模式下同时决定合并后是否自动投稿）</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>B站插件联动</Text>
          <Switch checked={draft.pluginLinkage} disabled={isCdp} onChange={(checked) => dispatchDraft({ type: 'update', key: 'pluginLinkage', value: checked })} checkedChildren="开" unCheckedChildren="关" size="small" />
        </div>
        <Text type="secondary" style={descStyle}>{isCdp ? '当前为 CDP 引擎，由主进程直接投稿，此项仅扩展引擎生效' : '开启后自动传递视频给扩展进行投稿'}</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>投稿引擎</Text>
          <Select
            size="small"
            style={{ width: 190 }}
            value={draft.uploadEngine}
            onChange={(v) => dispatchDraft({ type: 'update', key: 'uploadEngine', value: v })}
            options={[
              { value: 'extension', label: '浏览器扩展（兼容方案）' },
              { value: 'cdp', label: 'CDP 接管（新）' }
            ]}
          />
        </div>
        <Text type="secondary" style={descStyle}>
          CDP：主进程直接接管已登录浏览器，黑屏/最小化可继续运行；首次使用需在自动打开的浏览器里登录一次 B站（默认独立 profile）。
        </Text>

        {isCdp && (
          <>
            <div style={settingRowStyle}>
              <Text style={labelStyle}>投稿可见范围</Text>
              <Select
                size="small"
                style={{ width: 180 }}
                value={draft.uploadVisibility}
                onChange={(v) => dispatchDraft({ type: 'update', key: 'uploadVisibility', value: v })}
                options={[
                  { value: '仅自己可见', label: '仅自己可见' },
                  { value: '仅互关可见', label: '仅互关可见' },
                  { value: '公开可见', label: '公开可见' }
                ]}
              />
            </div>
            <Text type="secondary" style={descStyle}>选错会直接中止投稿而不会静默跳过，避免稿件意外公开</Text>
          </>
        )}

        <div style={settingRowStyle}>
          <Text style={labelStyle}>打开B站后最小化浏览器</Text>
          <Switch checked={draft.autoCloseBrowser} disabled={isCdp} onChange={(checked) => dispatchDraft({ type: 'update', key: 'autoCloseBrowser', value: checked })} checkedChildren="开" unCheckedChildren="关" size="small" />
        </div>
        <Text type="secondary" style={descStyle}>{isCdp ? '仅扩展引擎生效（CDP 方案支持后台/黑屏运行，无需最小化）' : '自动最小化浏览器窗口，不影响其他工作'}</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>投稿完成后关闭App</Text>
          <Switch checked={draft.autoCloseApp} onChange={(checked) => dispatchDraft({ type: 'update', key: 'autoCloseApp', value: checked })} checkedChildren="开" unCheckedChildren="关" size="small" />
        </div>
        <Text type="secondary" style={descStyle}>确认投稿完成后自动退出视频合并工具（后台运行模式下也会真正退出）</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>后台运行</Text>
          <Switch checked={draft.runInBackground} onChange={(checked) => dispatchDraft({ type: 'update', key: 'runInBackground', value: checked })} checkedChildren="开" unCheckedChildren="关" size="small" />
        </div>
        <Text type="secondary" style={descStyle}>关闭窗口后最小化到托盘，手机仍可远程控制</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>自动清理旧文件</Text>
          <Switch checked={draft.autoCleanEnabled} onChange={(checked) => dispatchDraft({ type: 'update', key: 'autoCleanEnabled', value: checked })} checkedChildren="开" unCheckedChildren="关" size="small" />
        </div>
        <Text type="secondary" style={descStyle}>默认关闭。开启后每 24 小时把过期录制片段与合并视频移至回收站（可恢复）</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>旧文件保留天数</Text>
          <div style={rightStyle}>
            <InputNumber
              value={draft.autoCleanDays}
              onChange={(v) => dispatchDraft({ type: 'update', key: 'autoCleanDays', value: typeof v === 'number' ? Math.max(1, Math.round(v)) : 7 })}
              style={{ width: 84 }}
              min={CONFIG_LIMITS.autoCleanDays.min}
              max={CONFIG_LIMITS.autoCleanDays.max}
              step={1}
              size="small"
              disabled={!draft.autoCleanEnabled}
            />
            <Text type="secondary" style={{ fontSize: 13 }}>天</Text>
          </div>
        </div>
        <Text type="secondary" style={{ ...descStyle, marginTop: -4 }}>超过该天数的场次会被自动清理（进回收站）</Text>

        <Divider orientation="left" plain style={sectionTitleStyle}>合并</Divider>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>录完自动合并</Text>
          <Switch checked={draft.autoMergeAfterRecord} onChange={(checked) => dispatchDraft({ type: 'update', key: 'autoMergeAfterRecord', value: checked })} checkedChildren="开" unCheckedChildren="关" size="small" />
        </div>
        <Text type="secondary" style={descStyle}>每场录制结束、文件稳定后自动合并成 MP4（不再等扫描/凌晨定时）；App 需保持运行（托盘运行也算）</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>定时自动合并（兜底）</Text>
          <Switch checked={draft.autoMergeEnabled} onChange={(checked) => dispatchDraft({ type: 'update', key: 'autoMergeEnabled', value: checked })} checkedChildren="开" unCheckedChildren="关" size="small" />
        </div>
        <Text type="secondary" style={descStyle}>每天到设定时间自动合并「昨天」场次；关机错过时间点当天启动后补跑一次</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>合并时间</Text>
          <Input type="time" value={draft.autoMergeTime} onChange={(e) => dispatchDraft({ type: 'update', key: 'autoMergeTime', value: e.target.value || '03:00' })} style={{ width: 110 }} size="small" disabled={!draft.autoMergeEnabled} />
        </div>
        <Text type="secondary" style={{ ...descStyle, marginTop: -4 }}>24 小时制。应用需保持运行（托盘运行也算）；正忙时自动稍后重试</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>合并后自动投稿</Text>
          <Switch checked={draft.autoMergeUpload} onChange={(checked) => dispatchDraft({ type: 'update', key: 'autoMergeUpload', value: checked })} checkedChildren="开" unCheckedChildren="关" size="small" disabled={!draft.autoMergeEnabled} />
        </div>
        <Text type="secondary" style={descStyle}>
          {isCdp ? '开启后定时合并完成自动执行 CDP 投稿（按当前设置的可见范围）；关闭则只合并' : '开启后定时合并完成自动打开 B站投稿页，由扩展接着上传；关闭则只合并'}
        </Text>

        <Divider orientation="left" plain style={sectionTitleStyle}>远程控制</Divider>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>手机控制面板</Text>
          <Switch checked={draft.controlEnabled} onChange={(checked) => dispatchDraft({ type: 'update', key: 'controlEnabled', value: checked })} checkedChildren="开" unCheckedChildren="关" size="small" />
        </div>
        <Text type="secondary" style={descStyle}>手机在同一 WiFi 下用浏览器访问控制面板</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>控制端口</Text>
          <div style={rightStyle}>
            <InputNumber
              value={draft.controlPort}
              onChange={(v) => dispatchDraft({ type: 'update', key: 'controlPort', value: typeof v === 'number' ? Math.round(v) : 9820 })}
              style={{ width: 110 }}
              min={CONFIG_LIMITS.controlPort.min}
              max={CONFIG_LIMITS.controlPort.max}
              step={1}
              size="small"
            />
          </div>
        </div>
        <Text type="secondary" style={descStyle}>默认 9820；保存后立即重启控制服务生效，无需重启 App</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>控制密码</Text>
          <Input.Password
            value={draft.controlPassword}
            onChange={(e) => dispatchDraft({ type: 'update', key: 'controlPassword', value: e.target.value })}
            style={{ width: 170 }}
            placeholder="留空则无需密码"
            size="small"
          />
        </div>
        <Text type="secondary" style={descStyle}>已设置密码时显示 ***（不回传明文/哈希）；输入新密码可修改，清空后保存则取消密码</Text>

        <Divider style={{ margin: '8px 0' }} />
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text type="secondary" style={{ fontSize: 12 }}>🩺 故障排查诊断包（密码已自动脱敏）</Text>
          <Button size="small" loading={exportingDiag} onClick={() => void handleExportDiagnostics()}>
            导出诊断包
          </Button>
        </div>
        <Text type="secondary" style={{ display: 'block', fontSize: 11, lineHeight: 1.5 }}>
          包含版本与 commit 信息、脱敏后的配置、近期投稿日志和最近几张失败截图，可打包发给 AI 或他人排查。
        </Text>
        <Text type="secondary" style={{ display: 'block', fontSize: 11, marginTop: 8, wordBreak: 'break-all' }}>
          {buildInfoText}
        </Text>
      </Space>
    </Drawer>
  )
}

export default SettingsDrawer
