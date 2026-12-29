// @vitest-environment jsdom
// React 真实交互测试：挂载 SettingsDrawer 与 MergeActionBar 验证「用户点击后界面行为」（不是纯函数自证）
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react'

const apiMock = {
  getNetworkInfo: vi.fn(async () => ({ ip: '192.168.1.100', port: 9820, listening: true })),
  onConfigUpdated: vi.fn(() => () => {}),
  getBuildInfo: vi.fn(async () => ({
    version: '1.0.0', commit: 'test1234', branch: 'master', builtAt: '2026-12-29T12:00:00.000Z',
    appVersion: '1.0.0', electron: '33.4.11', chrome: '130', node: '20', packaged: true,
  })),
  toggleControlServer: vi.fn(async () => ({ success: true })),
  exportDiagnostics: vi.fn(async () => ({ canceled: true })),
  selectFolder: vi.fn(async () => 'D:/chosen'),
}

;(globalThis as any).window.api = apiMock
// jsdom 没有 matchMedia，AntD 部分组件会读
if (!(window as any).matchMedia) {
  ;(window as any).matchMedia = () => ({ matches: false, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {} })
}

import SettingsDrawer from '../src/renderer/src/pages/SettingsDrawer'
import MergeActionBar from '../src/renderer/src/components/MergeActionBar'

const baseConfig: any = {
  maxIntervalHours: 2.5,
  concurrency: 3,
  autoOpenFolder: true,
  autoOpenWebsite: true,
  pluginLinkage: true,
  autoCloseBrowser: true,
  autoCloseApp: false,
  runInBackground: false,
  controlEnabled: true,
  controlPort: 9820,
  controlPassword: '',
  inputFolder2: '',
  autoCleanEnabled: false,
  autoCleanDays: 7,
  autoMergeEnabled: false,
  autoMergeTime: '03:00',
  autoMergeUpload: false,
  uploadEngine: 'extension',
  uploadVisibility: '仅自己可见',
}

afterEach(() => cleanup())
beforeEach(() => {
  vi.clearAllMocks()
  apiMock.toggleControlServer.mockResolvedValue({ success: true })
  ;(globalThis as any).window.api = apiMock
})

describe('SettingsDrawer 真实交互（jsdom 挂载）', () => {
  it('CDP 引擎下「插件联动」与「自动关闭浏览器」开关禁用，扩展引擎下可用', () => {
    const { unmount } = render(
      <SettingsDrawer visible={true} onClose={() => {}} config={{ ...baseConfig, uploadEngine: 'cdp' }} onSave={() => {}} darkMode={false} />
    )
    const switches = Array.from(document.querySelectorAll('button[role="switch"]')) as HTMLButtonElement[]
    // 初始设置行：按 switch 的 aria-checked/disabled 检查至少存在禁用态的开关（插件联动与自动关闭浏览器共 2 个因 CDP 禁用）
    const disabledSwitches = switches.filter((s) => s.disabled || s.classList.contains('ant-switch-disabled'))
    expect(disabledSwitches.length).toBeGreaterThanOrEqual(2)
    expect(document.body.textContent).toContain('当前为 CDP 引擎')
    unmount()

    render(<SettingsDrawer visible={true} onClose={() => {}} config={baseConfig} onSave={() => {}} darkMode={false} />)
    expect(document.body.textContent).not.toContain('当前为 CDP 引擎，由主进程直接投稿，此项仅扩展引擎生效')
  })

  it('无修改点取消直接关闭；修改开关后点取消弹出「放弃未保存的修改？」确认框，确认后才 onClose', async () => {
    const onClose = vi.fn()
    render(<SettingsDrawer visible={true} onClose={onClose} config={baseConfig} onSave={() => {}} darkMode={false} />)
    // 第一次：干净关闭
    const cancelBtns = screen.getAllByRole('button', { name: /取\s*消/ }).filter((b) => !b.closest('.ant-modal'))
    fireEvent.click(cancelBtns[0])
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(document.body.textContent).not.toContain('放弃未保存的修改？')
    onClose.mockClear()

    // 修改「后台运行」开关（标签所在的 settingRow 容器内精确找 switch）
    const bgLabel = screen.getByText('后台运行')
    const row = bgLabel.closest('div')!
    const sw = row.querySelector('button[role="switch"]') as HTMLButtonElement
    expect(sw).toBeTruthy()
    fireEvent.click(sw);
    fireEvent.click(cancelBtns[0]);
    expect(onClose).not.toHaveBeenCalled()
    // AntD Modal.confirm 异步挂载 portal：用正则文本或弹窗内按钮定位，不依赖精确全等节点切分
    const okBtn = await screen.findByRole('button', { name: '放弃修改' })
    expect(document.querySelector('.ant-modal')?.textContent || '').toMatch(/放弃未保存的修改/)
    fireEvent.click(okBtn)
    await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('保存时 toggleControlServer 失败（端口占用）时不关闭抽屉，保留设置现场并报错', async () => {
    apiMock.toggleControlServer.mockRejectedValueOnce(new Error('端口被占用'))
    const onSave = vi.fn()
    const onClose = vi.fn()
    render(<SettingsDrawer visible={true} onClose={onClose} config={baseConfig} onSave={onSave} darkMode={false} />)
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }))
    // 等异步 onSave + toggleControlServer reject 完成
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('端口被占用')
  })
})

describe('MergeActionBar 真实交互', () => {
  const props = {
    processing: false, progress: 0, statusText: '', elapsedSeconds: 0, batchProgress: {},
    folders: [] as any[], selectedRowKeys: [] as React.Key[],
    onMerge: vi.fn(), onCancelMerge: vi.fn(), onOpenDirectory: vi.fn(), onOpenOutputDirectory: vi.fn(), onOpenCleanup: vi.fn(),
  }

  it('合并进行中展示停止/取消入口并能点击触发取消回调，空闲时不显示取消入口', () => {
    const { unmount } = render(<MergeActionBar {...props} processing={true} progress={42} statusText="正在合并..." />)
    const stopBtns = screen.getAllByRole('button', { name: /取消合并|停止合并/ })
    expect(stopBtns.length).toBeGreaterThan(0)
    fireEvent.click(stopBtns[0])
    expect(props.onCancelMerge).toHaveBeenCalledTimes(1)
    unmount()

    render(<MergeActionBar {...props} processing={false} />)
    expect(screen.queryByRole('button', { name: /取消合并|停止合并/ })).toBeNull()
  })
})
