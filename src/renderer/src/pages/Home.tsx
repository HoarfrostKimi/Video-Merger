import { useCallback, useEffect, useRef, useState } from 'react'
import {
  BulbFilled,
  BulbOutlined,
  CheckCircleFilled,
  CloseOutlined,
  CopyOutlined,
  ExclamationCircleFilled,
  RedoOutlined,
  ScanOutlined,
  SettingOutlined,
  SyncOutlined,
  UploadOutlined
} from '@ant-design/icons'
import SettingsDrawer from './SettingsDrawer'
import WorkspaceSidebar from '../components/WorkspaceSidebar'
import HeroConsole from '../components/HeroConsole'
import FolderToolbar from '../components/FolderToolbar'
import MergeTable from '../components/MergeTable'
import SubFileList from '../components/SubFileList'
import HiddenFoldersPanel from '../components/HiddenFoldersPanel'
import MergeActionBar from '../components/MergeActionBar'
import UploadModal from '../components/UploadModal'
import FileCleanupModal from '../components/FileCleanupModal'
import HealthBanner from '../components/HealthBanner'
import RecordingConsoleView from '../components/RecordingConsoleView'
import { formatTime } from '../utils/format'
import { useAppConfig } from '../hooks/useAppConfig'
import { useScanWorkspace } from '../hooks/useScanWorkspace'
import { useUploadFlow } from '../hooks/useUploadFlow'
import { useMergeController } from '../hooks/useMergeController'

interface HomeProps {
  darkMode: boolean
  onToggleDarkMode: (value: boolean) => void
}

function Home({ darkMode, onToggleDarkMode }: HomeProps): JSX.Element {
  const config = useAppConfig()
  const upload = useUploadFlow(config.uploadEngine)

  const [showSettings, setShowSettings] = useState(false)
  const [workspaceView, setWorkspaceView] = useState<'merge' | 'recording'>('merge')
  const [recordingVisited, setRecordingVisited] = useState(false)
  const [cleanupOpen, setCleanupOpen] = useState(false)
  const [ffmpegReady, setFfmpegReady] = useState<boolean | null>(null)

  // 会话内「首次自动打开目录 / 首次打开投稿页」标记：换输入目录时由扫描工作区复位
  const folderOpenedRef = useRef(false)
  const websiteOpenedRef = useRef(false)

  const scan = useScanWorkspace({ config, folderOpenedRef, websiteOpenedRef })
  const merge = useMergeController({
    config,
    folders: scan.folders,
    setFolders: scan.setFolders,
    selectedRowKeys: scan.selectedRowKeys,
    setSelectedRowKeys: scan.setSelectedRowKeys,
    genMergeFileName: scan.genMergeFileName,
    loadMergedFiles: upload.loadMergedFiles,
    runCdpTracked: upload.runCdpTracked,
    folderOpenedRef,
    websiteOpenedRef,
  })

  const handleSelectWorkspaceView = useCallback((view: 'merge' | 'recording') => {
    setWorkspaceView(view)
    // 首次进入才挂载录播工作区；之后切回工作台只隐藏不卸载，播放器和房间列表不重建。
    if (view === 'recording') setRecordingVisited(true)
  }, [])

  // FFmpeg 健康检查（替换静态假标签）
  const refreshFfmpegStatus = useCallback(async () => {
    if (!window.api) return
    setFfmpegReady(null)
    try {
      const r = await window.api.checkFfmpeg()
      setFfmpegReady(!!r.ok)
    } catch {
      setFfmpegReady(false)
    }
  }, [])

  useEffect(() => {
    void refreshFfmpegStatus()
  }, [refreshFfmpegStatus])

  // 手机端删除文件等外部变化：刷新扫描与已合并列表
  const { refreshScan } = scan
  const { loadMergedFiles } = upload
  useEffect(() => {
    if (!window.api) return
    const unsubscribe = window.api.onFilesChanged(() => {
      void refreshScan(false)
      void loadMergedFiles()
    })
    return unsubscribe
  }, [refreshScan, loadMergedFiles])

  const handleOpenCleanup = useCallback(() => setCleanupOpen(true), [])

  const folderToolbar = (
    <FolderToolbar
      inputFolders={config.inputFolders}
      outputFolder={config.outputFolder}
      scanning={scan.scanning}
      hiddenFolderCount={scan.hiddenFolders.length}
      showHidden={scan.showHidden}
      onSelectInput={(index) => { void scan.handleSelectInputFolderAt(index) }}
      onAddInput={scan.handleAddInputFolder}
      onRemoveInput={(index) => { void scan.handleRemoveInputFolder(index) }}
      onSelectOutput={scan.handleSelectOutputFolder}
      onScan={scan.handleScan}
      onOpenInput={(path) => { void scan.handleOpenInputPath(path) }}
      onOpenOutput={scan.handleOpenOutputDirectory}
      onToggleHidden={scan.handleToggleHidden}
    />
  )

  const inputFolder = scan.inputFolder
  const lastMergeSummary = merge.lastMergeSummary

  return (
    <div className="vm-app">
      <div className="vm-ambient" aria-hidden="true">
        <span className="vm-blob vm-blob-1" />
        <span className="vm-blob vm-blob-2" />
        <span className="vm-blob vm-blob-3" />
        <span className="vm-blob vm-blob-4" />
      </div>

      <WorkspaceSidebar
        darkMode={darkMode}
        activeView={workspaceView}
        onSelectView={handleSelectWorkspaceView}
        onToggleDarkMode={onToggleDarkMode}
        ffmpegReady={ffmpegReady}
        onRefreshFfmpeg={() => { void refreshFfmpegStatus() }}
        mergedCount={upload.mergedFiles.length}
        controlEnabled={config.controlEnabled}
        onOpenUpload={upload.handleOpenUploadModal}
        onOpenCleanup={handleOpenCleanup}
        onOpenSettings={() => setShowSettings(true)}
      />

      <main className="vm-main" style={{ display: workspaceView === 'merge' ? undefined : 'none' }}>
        <header className="vm-topbar">
          <div>
            <p className="vm-topbar-eyebrow">Local Workspace · Aurora Glass</p>
            <h1 className="vm-topbar-title">视频自动合并</h1>
            <p className="vm-topbar-sub">录制分段按场次无损合并为 MP4，支持定时合并、手机控制与 B 站投稿</p>
          </div>
          <div className="vm-topbar-actions">
            <button type="button" className="vm-chip-btn" onClick={upload.handleOpenUploadModal} title="查看待投稿文件">
              <UploadOutlined />
              <span>已合并</span>
              <span className="vm-count-badge">{upload.mergedFiles.length}</span>
            </button>
            <button type="button" className="vm-icon-btn" onClick={() => setShowSettings(true)} title="设置" aria-label="设置">
              <SettingOutlined />
            </button>
            <button
              type="button"
              className="vm-icon-btn"
              onClick={() => onToggleDarkMode(!darkMode)}
              title={darkMode ? '切换到浅色模式' : '切换到深色模式'}
              aria-label={darkMode ? '切换到浅色模式' : '切换到深色模式'}
            >
              {darkMode ? <BulbFilled style={{ color: '#FFD60A' }} /> : <BulbOutlined />}
            </button>
          </div>
        </header>

        <HealthBanner />

        <HeroConsole
          folders={scan.folders}
          selectedRowKeys={scan.selectedRowKeys}
          batchProgress={merge.batchProgress}
          processing={merge.processing}
          progress={merge.progress}
          statusText={merge.statusText}
          elapsedSeconds={merge.elapsedSeconds}
          onMerge={merge.handleClickMerge}
          onCancelMerge={merge.handleCancelMerge}
        />

        {upload.cdpRunning && (
          <div className="vm-live-banner">
            <span className="vm-live-banner-icon"><SyncOutlined spin /></span>
            <div className="vm-live-banner-body">
              <div className="vm-live-banner-title">CDP 投稿进行中 · 已用时 {formatTime(upload.cdpElapsed)}</div>
              <div className="vm-live-banner-sub">{upload.cdpStatusText || '正在处理投稿任务'} · 可最小化或黑屏运行，请勿关闭投稿标签页</div>
            </div>
          </div>
        )}

        {lastMergeSummary && !merge.processing && (
          <section className={`vm-result-card ${lastMergeSummary.failures.length > 0 ? 'has-failures' : 'is-success'}`}>
            <div className="vm-result-head">
              <span className="vm-result-icon">
                {lastMergeSummary.failures.length > 0 ? <ExclamationCircleFilled /> : <CheckCircleFilled />}
              </span>
              <div className="vm-result-title-wrap">
                <div className="vm-result-title">
                  上轮合并结果：成功 {lastMergeSummary.successCount} / {lastMergeSummary.totalCount} 组
                  {lastMergeSummary.failCount ? ` · 失败 ${lastMergeSummary.failCount}` : ''}
                  {lastMergeSummary.partialCount ? ` · ${lastMergeSummary.partialCount} 组有分段跳过` : ''}
                </div>
                <div className="vm-result-sub">合并产物保存在输出目录，可随时在「已合并」中投稿。</div>
              </div>
              <div className="vm-result-actions">
                {lastMergeSummary.failures.length > 0 && (
                  <>
                    <button type="button" className="vm-ghost-btn" onClick={merge.handleCopyFailureReasons}>
                      <CopyOutlined /> 复制失败原因
                    </button>
                    <button type="button" className="vm-primary-pill" onClick={merge.handleRetryFailed}>
                      <RedoOutlined /> 重试失败项
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="vm-ghost-btn"
                  onClick={merge.dismissSummary}
                >
                  <CloseOutlined /> 关闭
                </button>
              </div>
            </div>
            {lastMergeSummary.failures.length > 0 ? (
              <div className="vm-result-body">
                {lastMergeSummary.failures.map((f) => (
                  <div className="vm-result-failure-row" key={f.key}>
                    <span className="vm-result-failure-name">{f.folderName}</span>
                    <span className="vm-result-failure-error">{f.error}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="vm-result-body">
                <span style={{ color: 'var(--vm-text-2)' }}>本轮全部任务均已进入合并收尾流程。</span>
              </div>
            )}
          </section>
        )}

        <div className="vm-workspace-grid">
          <div className="vm-col-main">
            {scan.folders.length > 0 ? (
              <MergeTable
                folders={scan.folders}
                headerActions={folderToolbar}
                selectedRowKeys={scan.selectedRowKeys}
                selectedFolderKey={scan.selectedFolder?.key || null}
                onSelectAll={scan.handleSelectAllKeys}
                onClearSelection={scan.handleClearSelection}
                onHideSelected={scan.handleHideSelected}
                hiddenFolderCount={scan.hiddenFolders.length}
                showHidden={scan.showHidden}
                onToggleHidden={scan.handleToggleHidden}
                onRowClick={scan.handleRowClick}
                onSelectionChange={scan.setSelectedRowKeys}
                genMergeFileName={scan.genMergeFileName}
              />
            ) : (
              !scan.scanning && !merge.processing && (
                <section className="vm-glass-card vm-empty-card">
                  <div className="vm-empty-scope">{folderToolbar}</div>
                  <div className="vm-empty-icon"><ScanOutlined /></div>
                  <h2 className="vm-empty-title">
                    {inputFolder
                      ? (scan.hiddenFolders.length > 0 ? '当前分组均已排除' : '没有发现待合并的视频')
                      : '还没有选择录制目录'}
                  </h2>
                  <p className="vm-empty-text">
                    {inputFolder
                      ? (scan.hiddenFolders.length > 0
                          ? `有 ${scan.hiddenFolders.length} 个已排除分组，可在右侧面板恢复；也可以调整同场间隔后重新扫描。`
                          : '请检查目录或调整同场判定间隔后重新扫描；已经合并过的场次不会重复出现。')
                      : '选择录播姬等工具产出的视频目录（支持添加多个目录，B站/抖音同时扫描），点击「扫描视频」或下方按钮开始。'}
                  </p>
                  <div className="vm-empty-action">
                    {!inputFolder ? (
                      <button type="button" className="vm-primary-pill" onClick={() => { void scan.handleSelectInputFolderAt(0) }}>
                        <UploadOutlined /> 选择录制目录
                      </button>
                    ) : (
                      <button type="button" className="vm-primary-pill" onClick={() => { void scan.handleScan() }} disabled={scan.scanning}>
                        {scan.scanning ? <SyncOutlined spin /> : <ScanOutlined />} {scan.scanning ? '扫描中…' : '重新扫描'}
                      </button>
                    )}
                  </div>
                </section>
              )
            )}
          </div>

          <div className="vm-col-side">
            <SubFileList selectedFolder={scan.selectedFolder} />
            {scan.showHidden && scan.hiddenFolders.length > 0 && (
              <HiddenFoldersPanel
                hiddenFolders={scan.hiddenFolders}
                onRestoreOne={scan.handleRestoreOne}
                onRestoreAll={scan.handleRestoreAll}
              />
            )}
          </div>
        </div>

        <MergeActionBar
          processing={merge.processing}
          progress={merge.progress}
          statusText={merge.statusText}
          elapsedSeconds={merge.elapsedSeconds}
          batchProgress={merge.batchProgress}
          folders={scan.folders}
          selectedRowKeys={scan.selectedRowKeys}
          onMerge={merge.handleClickMerge}
          onCancelMerge={merge.handleCancelMerge}
          onOpenDirectory={scan.handleOpenInputDirectory}
          onOpenOutputDirectory={scan.handleOpenOutputDirectory}
          onOpenCleanup={handleOpenCleanup}
        />
      </main>

      {recordingVisited && (
        <div
          className="vm-recording-stage"
          style={{ display: workspaceView === 'recording' ? undefined : 'none' }}
        >
          <RecordingConsoleView />
        </div>
      )}

      <SettingsDrawer
        visible={showSettings}
        onClose={() => setShowSettings(false)}
        config={{
          maxIntervalHours: config.maxIntervalHours,
          concurrency: config.concurrency,
          autoOpenFolder: config.autoOpenFolder,
          autoOpenWebsite: config.autoOpenWebsite,
          pluginLinkage: config.pluginLinkage,
          autoCloseBrowser: config.autoCloseBrowser,
          autoCloseApp: config.autoCloseApp,
          runInBackground: config.runInBackground,
          controlEnabled: config.controlEnabled,
          controlPort: config.controlPort,
          controlPassword: config.controlPassword,
          inputFolder2: config.inputFolders[1] || '',
          autoCleanEnabled: config.autoCleanEnabled,
          autoCleanDays: config.autoCleanDays,
          autoMergeAfterRecord: config.autoMergeAfterRecord,
          autoMergeEnabled: config.autoMergeEnabled,
          autoMergeTime: config.autoMergeTime,
          autoMergeUpload: config.autoMergeUpload,
          uploadEngine: config.uploadEngine,
          uploadVisibility: config.uploadVisibility
        }}
        onSave={config.saveFromSettingsDrawer}
        darkMode={darkMode}
      />

      <FileCleanupModal
        open={cleanupOpen}
        onClose={() => setCleanupOpen(false)}
        onDeleted={() => {
          void scan.refreshScan(false)
          void upload.loadMergedFiles()
        }}
      />

      <UploadModal
        visible={upload.showUploadModal}
        mergedFiles={upload.mergedFiles}
        uploading={upload.uploading}
        uploadElapsed={upload.uploadElapsed}
        uploadDone={upload.uploadDone}
        uploadingFileNames={upload.uploadingFileNames}
        selectedKeys={upload.uploadSelectedKeys}
        onClose={upload.handleCloseUploadModal}
        onSelectChange={upload.setUploadSelectedKeys}
        onUpload={upload.handleUpload}
        onDeleteFile={upload.handleDeleteUploadFile}
      />
    </div>
  )
}

export default Home
