import { useState, useReducer, useEffect, useRef } from 'react'
import { Drawer, Button, Space, Input, Switch, Typography, Divider, Select, message } from 'antd'

const { Text } = Typography

interface SettingsDrawerProps {
  visible: boolean
  onClose: () => void
  config: AppConfig
  onSave: (config: Partial<AppConfig>) => void
  darkMode: boolean
}

// draft 状态类型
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
      return { ...state, [action.key]: action.value as any }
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
  autoMergeEnabled: false,
  autoMergeTime: '03:00',
  autoMergeUpload: false,
  uploadEngine: 'extension',
  uploadVisibility: '仅自己可见'
}

function SettingsDrawer({ visible, onClose, config, onSave, darkMode: _darkMode }: SettingsDrawerProps): JSX.Element {
  const [draft, dispatchDraft] = useReducer(draftReducer, initialDraft)

  // 网络信息状态
  const [networkIp, setNetworkIp] = useState('')
  const [networkPort, setNetworkPort] = useState(0)

  // config prop 每次父组件渲染都是新对象，用 ref 保存最新值，
  // 避免把 config 放进依赖数组导致 draft 被反复重置（用户刚改的开关会被冲掉）
  const configRef = useRef(config)
  configRef.current = config

  // 打开时用当前配置初始化 draft 值 + 获取网络信息（只在「打开」那一刻初始化）
  useEffect(() => {
    if (!visible) return
    const cfgNow = configRef.current
    dispatchDraft({
      type: 'init',
      payload: {
        maxIntervalHours: cfgNow.maxIntervalHours ?? 2.5,
        concurrency: cfgNow.concurrency ?? 3,
        autoOpenFolder: cfgNow.autoOpenFolder ?? true,
        autoOpenWebsite: cfgNow.autoOpenWebsite ?? true,
        pluginLinkage: cfgNow.pluginLinkage ?? false,
        autoCloseBrowser: cfgNow.autoCloseBrowser ?? false,
        autoCloseApp: cfgNow.autoCloseApp ?? true,
        runInBackground: cfgNow.runInBackground ?? false,
        controlEnabled: cfgNow.controlEnabled ?? true,
        controlPort: cfgNow.controlPort ?? 9820,
        inputFolder2: cfgNow.inputFolder2 ?? '',
        controlPassword: cfgNow.controlPassword ?? '',
        autoCleanEnabled: cfgNow.autoCleanEnabled ?? false,
        autoCleanDays: cfgNow.autoCleanDays ?? 7,
        autoMergeEnabled: cfgNow.autoMergeEnabled ?? false,
        autoMergeTime: cfgNow.autoMergeTime || '03:00',
        autoMergeUpload: cfgNow.autoMergeUpload ?? false,
        uploadEngine: cfgNow.uploadEngine === 'cdp' ? 'cdp' : 'extension',
        uploadVisibility: cfgNow.uploadVisibility || '仅自己可见'
      }
    })
    fetchNetworkInfo()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible])

  // 监听 config:updated 时刷新网络信息
  useEffect(() => {
    if (!window.api) return
    const unsubscribe = window.api.onConfigUpdated(() => {
      fetchNetworkInfo()
    })
    return unsubscribe
  }, [])

  const fetchNetworkInfo = async () => {
    if (!window.api) return
    try {
      const info = await window.api.getNetworkInfo()
      setNetworkIp(info.ip || '')
      setNetworkPort(info.port || 0)
    } catch {
      // ignore
    }
  }

  const handleSave = () => {
    const newConfig: Partial<AppConfig> = { ...draft }
    onSave(newConfig)
    if (window.api) {
      window.api.toggleControlServer(draft.controlEnabled, draft.controlPort)
    }
    onClose()
    message.success('设置已保存')
  }

  const isNetworkAvailable = networkIp && networkIp !== '0.0.0.0' && networkIp !== '127.0.0.1'

  const descStyle: React.CSSProperties = { fontSize: 12, marginTop: 2 }
  const sectionTitleStyle: React.CSSProperties = { fontSize: 13, fontWeight: 600, color: 'var(--color-text-secondary)' }
  const settingRowStyle: React.CSSProperties = {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: '8px 0',
    borderBottom: '1px solid var(--color-border-base)'
  }
  const labelStyle: React.CSSProperties = { fontSize: 14, flex: 1, minWidth: 0, marginRight: 12 }
  const rightStyle: React.CSSProperties = { flexShrink: 0, display: 'flex', alignItems: 'center', gap: 8 }

  return (
    <Drawer
      title={<span style={{ fontSize: 16 }}>⚙️ 设置</span>}
      open={visible}
      onClose={onClose}
      width={440}
      footer={
        <div style={{ textAlign: 'right' }}>
          <Button type="primary" onClick={handleSave} size="large" style={{ paddingLeft: 28, paddingRight: 28 }}>
            保存设置
          </Button>
        </div>
      }
    >
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        {/* 局域网访问信息 */}
        <div
          style={{
            padding: '14px 16px',
            borderRadius: 10,
            background: 'var(--color-bg-info)',
            border: '1px solid var(--color-border-info)'
          }}
        >
          <Text strong style={{ display: 'block', marginBottom: 10, fontSize: 14 }}>
            📱 手机局域网访问
          </Text>
          {isNetworkAvailable ? (
            <div>
              <Text copyable style={{ fontSize: 16, color: 'var(--color-success)', fontWeight: 600, wordBreak: 'break-all' }}>
                http://{networkIp}:{networkPort}
              </Text>
              <Text type="secondary" style={{ display: 'block', marginTop: 4, fontSize: 12 }}>
                手机连接同一 WiFi 后访问此地址
              </Text>
            </div>
          ) : (
            <Text type="secondary" style={{ fontSize: 13 }}>未检测到局域网连接，请确认电脑已连接有线网络</Text>
          )}
        </div>

        {/* ===== 基础设置 ===== */}
        <Divider orientation="left" plain style={sectionTitleStyle}>
          基础设置
        </Divider>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>同场直播判定间隔</Text>
          <div style={rightStyle}>
            <Input
              type="number"
              value={draft.maxIntervalHours}
              onChange={(e) => dispatchDraft({ type: 'update', key: 'maxIntervalHours', value: Number(e.target.value) || 2.5 })}
              style={{ width: 72 }}
              min={0.5}
              max={12}
              step={0.5}
              size="small"
            />
            <Text type="secondary" style={{ fontSize: 13 }}>小时</Text>
          </div>
        </div>
        <Text type="secondary" style={{ ...descStyle, marginTop: -4 }}>超过此间隔视为不同场直播</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>并行合并数</Text>
          <div style={rightStyle}>
            <Input
              type="number"
              value={draft.concurrency}
              onChange={(e) => dispatchDraft({ type: 'update', key: 'concurrency', value: Number(e.target.value) || 3 })}
              style={{ width: 72 }}
              min={1}
              max={8}
              step={1}
              size="small"
            />
            <Text type="secondary" style={{ fontSize: 13 }}>个</Text>
          </div>
        </div>
        <Text type="secondary" style={{ ...descStyle, marginTop: -4 }}>同时合并的分组数量，建议 2-4</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>额外扫描目录</Text>
          <div style={rightStyle}>
            <Input
              value={draft.inputFolder2}
              onChange={(e) => dispatchDraft({ type: 'update', key: 'inputFolder2', value: e.target.value })}
              style={{ width: 240 }}
              placeholder="留空只扫主目录"
              size="small"
            />
            <Button size="small" onClick={async () => {
              if (!window.api) return
              try {
                const folder = await window.api.selectFolder()
                dispatchDraft({ type: 'update', key: 'inputFolder2', value: folder })
              } catch {}
            }}>浏览</Button>
          </div>
        </div>
        <Text type="secondary" style={{ ...descStyle, marginTop: -4 }}>扫描时会同时扫描此目录</Text>

        {/* ===== 自动化设置 ===== */}
        <Divider orientation="left" plain style={sectionTitleStyle}>
          自动化
        </Divider>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>合并后自动打开输出文件夹</Text>
          <Switch
            checked={draft.autoOpenFolder}
            onChange={(checked) => dispatchDraft({ type: 'update', key: 'autoOpenFolder', value: checked })}
            checkedChildren="开"
            unCheckedChildren="关"
            size="small"
          />
        </div>
        <Text type="secondary" style={descStyle}>仅首次合并后打开</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>合并后自动打开B站投稿页</Text>
          <Switch
            checked={draft.autoOpenWebsite}
            onChange={(checked) => dispatchDraft({ type: 'update', key: 'autoOpenWebsite', value: checked })}
            checkedChildren="开"
            unCheckedChildren="关"
            size="small"
          />
        </div>
        <Text type="secondary" style={descStyle}>仅首次合并后打开</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>B站插件联动</Text>
          <Switch
            checked={draft.pluginLinkage}
            onChange={(checked) => dispatchDraft({ type: 'update', key: 'pluginLinkage', value: checked })}
            checkedChildren="开"
            unCheckedChildren="关"
            size="small"
          />
        </div>
        <Text type="secondary" style={descStyle}>开启后自动传递视频给插件进行投稿</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>投稿引擎</Text>
          <Select
            size="small"
            style={{ width: 180 }}
            value={draft.uploadEngine}
            onChange={(v) => dispatchDraft({ type: 'update', key: 'uploadEngine', value: v })}
            options={[
              { value: 'extension', label: '浏览器扩展（旧）' },
              { value: 'cdp', label: 'CDP 接管（新）' }
            ]}
          />
        </div>
        <Text type="secondary" style={descStyle}>
          CDP：主进程直接接管已登录浏览器，黑屏/最小化可继续运行，不会静默跳过必填项。
          首次使用需在自动打开的浏览器里登录一次 B站（使用独立 profile，不影响日常浏览器）。
        </Text>

        {draft.uploadEngine === 'cdp' && (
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
            <Text type="secondary" style={descStyle}>
              选错会直接中止投稿而不会静默跳过，避免稿件意外公开
            </Text>
          </>
        )}

        <div style={settingRowStyle}>
          <Text style={labelStyle}>打开B站后最小化浏览器</Text>
          <Switch
            checked={draft.autoCloseBrowser}
            onChange={(checked) => dispatchDraft({ type: 'update', key: 'autoCloseBrowser', value: checked })}
            checkedChildren="开"
            unCheckedChildren="关"
            size="small"
          />
        </div>
        <Text type="secondary" style={descStyle}>自动最小化浏览器窗口，不影响其他工作</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>投稿完成后关闭App</Text>
          <Switch
            checked={draft.autoCloseApp}
            onChange={(checked) => dispatchDraft({ type: 'update', key: 'autoCloseApp', value: checked })}
            checkedChildren="开"
            unCheckedChildren="关"
            size="small"
          />
        </div>
        <Text type="secondary" style={descStyle}>投稿完成后自动退出视频合并工具</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>后台运行</Text>
          <Switch
            checked={draft.runInBackground}
            onChange={(checked) => dispatchDraft({ type: 'update', key: 'runInBackground', value: checked })}
            checkedChildren="开"
            unCheckedChildren="关"
            size="small"
          />
        </div>
        <Text type="secondary" style={descStyle}>关闭窗口后最小化到托盘，手机仍可远程控制</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>自动清理旧文件</Text>
          <Switch
            checked={draft.autoCleanEnabled}
            onChange={(checked) => dispatchDraft({ type: 'update', key: 'autoCleanEnabled', value: checked })}
            checkedChildren="开"
            unCheckedChildren="关"
            size="small"
          />
        </div>
        <Text type="secondary" style={descStyle}>默认关闭。开启后每 24 小时把过期的录制片段与合并视频移至回收站（可恢复）</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>旧文件保留天数</Text>
          <div style={rightStyle}>
            <Input
              type="number"
              value={draft.autoCleanDays}
              onChange={(e) => dispatchDraft({ type: 'update', key: 'autoCleanDays', value: Number(e.target.value) || 7 })}
              style={{ width: 72 }}
              min={1}
              max={365}
              step={1}
              size="small"
              disabled={!draft.autoCleanEnabled}
            />
            <Text type="secondary" style={{ fontSize: 13 }}>天</Text>
          </div>
        </div>
        <Text type="secondary" style={{ ...descStyle, marginTop: -4 }}>
          超过该天数的录制片段 / 合并视频会被自动清理（按直播时间判断）
        </Text>

        {/* ===== 定时自动合并 ===== */}
        <Divider orientation="left" plain style={sectionTitleStyle}>
          定时合并
        </Divider>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>定时自动合并</Text>
          <Switch
            checked={draft.autoMergeEnabled}
            onChange={(checked) => dispatchDraft({ type: 'update', key: 'autoMergeEnabled', value: checked })}
            checkedChildren="开"
            unCheckedChildren="关"
            size="small"
          />
        </div>
        <Text type="secondary" style={descStyle}>
          每天到设定时间自动合并「昨天」录制的场次，已合并过的会自动跳过
        </Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>合并时间</Text>
          <Input
            type="time"
            value={draft.autoMergeTime}
            onChange={(e) => dispatchDraft({ type: 'update', key: 'autoMergeTime', value: e.target.value || '03:00' })}
            style={{ width: 110 }}
            size="small"
            disabled={!draft.autoMergeEnabled}
          />
        </div>
        <Text type="secondary" style={{ ...descStyle, marginTop: -4 }}>
          24 小时制。应用需保持运行（最小化到托盘也算）
        </Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>合并后自动投稿</Text>
          <Switch
            checked={draft.autoMergeUpload}
            onChange={(checked) => dispatchDraft({ type: 'update', key: 'autoMergeUpload', value: checked })}
            checkedChildren="开"
            unCheckedChildren="关"
            size="small"
            disabled={!draft.autoMergeEnabled}
          />
        </div>
        <Text type="secondary" style={descStyle}>
          开启后合并完成会自动打开 B站投稿页，由插件接着上传；关闭则只合并
        </Text>

        {/* ===== 远程控制 ===== */}
        <Divider orientation="left" plain style={sectionTitleStyle}>
          远程控制
        </Divider>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>手机控制面板</Text>
          <Switch
            checked={draft.controlEnabled}
            onChange={(checked) => dispatchDraft({ type: 'update', key: 'controlEnabled', value: checked })}
            checkedChildren="开"
            unCheckedChildren="关"
            size="small"
          />
        </div>
        <Text type="secondary" style={descStyle}>手机在同一 WiFi 下用浏览器访问控制面板</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>控制端口</Text>
          <div style={rightStyle}>
            <Input
              type="number"
              value={draft.controlPort}
              onChange={(e) => dispatchDraft({ type: 'update', key: 'controlPort', value: Number(e.target.value) || 9820 })}
              style={{ width: 90 }}
              min={1024}
              max={65535}
              step={1}
              size="small"
            />
          </div>
        </div>
        <Text type="secondary" style={descStyle}>默认 9820，修改后需重启 App 生效</Text>

        <div style={settingRowStyle}>
          <Text style={labelStyle}>控制密码</Text>
          <Input.Password
            value={draft.controlPassword}
            onChange={(e) => dispatchDraft({ type: 'update', key: 'controlPassword', value: e.target.value })}
            style={{ width: 160 }}
            placeholder="留空则无需密码"
            size="small"
          />
        </div>
        <Text type="secondary" style={descStyle}>已设置密码时显示 ***（不回传明文）；输入新密码可修改，清空后保存则取消密码</Text>
      </Space>
    </Drawer>
  )
}

export default SettingsDrawer
