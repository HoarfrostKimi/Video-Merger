// hooks/useUploadFlow.ts - 已合并文件列表、待投稿弹窗、扩展上传轮询与 CDP 投稿状态跟踪
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Key } from 'react'
import { message } from 'antd'
import { getErrorMessage } from '../../../shared/errorMessage'

export interface MergedFileItem {
  index: number
  name: string
  path: string
  mtime: number
  size?: number
}

export interface CdpTrackResult {
  ok: boolean
  error?: string
}

export function useUploadFlow(uploadEngine: 'extension' | 'cdp') {
  const [mergedFiles, setMergedFiles] = useState<MergedFileItem[]>([])
  const [showUploadModal, setShowUploadModal] = useState(false)
  const [uploadSelectedKeys, setUploadSelectedKeys] = useState<Key[]>([])
  const [uploading, setUploading] = useState(false)
  const [uploadElapsed, setUploadElapsed] = useState(0)
  const [uploadDone, setUploadDone] = useState(false)
  const [uploadingFileNames, setUploadingFileNames] = useState<string[]>([])
  const [cdpRunning, setCdpRunning] = useState(false)
  const [cdpStatusText, setCdpStatusText] = useState('')
  const [cdpElapsed, setCdpElapsed] = useState(0)

  const uploadPollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const cdpStatusTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(() => {
    return () => {
      if (uploadPollRef.current) clearInterval(uploadPollRef.current)
      if (cdpStatusTimerRef.current) clearInterval(cdpStatusTimerRef.current)
    }
  }, [])

  const loadMergedFiles = useCallback(async () => {
    if (!window.api) return
    try {
      const list = await window.api.getMergedFiles()
      setMergedFiles(list)
    } catch {
      /* ignore */
    }
  }, [])

  // 首次进入拉取已合并文件列表（原先在首屏配置加载回调里）
  useEffect(() => {
    void loadMergedFiles()
  }, [loadMergedFiles])

  // CDP 投稿独立状态跟踪：不弹日志面板、不订阅日志流，仅轮询阶段状态与耗时
  const runCdpTracked = useCallback(async (paths: string[]): Promise<CdpTrackResult> => {
    if (!window.api || paths.length === 0) return { ok: true }
    setCdpRunning(true)
    setCdpElapsed(0)
    setCdpStatusText('正在启动 CDP 投稿...')
    const start = Date.now()
    if (cdpStatusTimerRef.current) clearInterval(cdpStatusTimerRef.current)
    cdpStatusTimerRef.current = setInterval(async () => {
      setCdpElapsed(Math.floor((Date.now() - start) / 1000))
      try {
        const st = await window.api!.getBiliStatus()
        if (st.message) setCdpStatusText(st.message)
      } catch {
        /* ignore */
      }
    }, 1000)
    try {
      await window.api.uploadMergedFiles(paths)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: getErrorMessage(err, 'CDP 投稿未完成') }
    } finally {
      if (cdpStatusTimerRef.current) clearInterval(cdpStatusTimerRef.current)
      cdpStatusTimerRef.current = null
      setCdpRunning(false)
      void loadMergedFiles()
    }
  }, [loadMergedFiles])

  // 投稿上传处理
  const handleUpload = useCallback(async (selectedPaths: string[]) => {
    if (!window.api || selectedPaths.length === 0) return

    if (uploadEngine === 'cdp') {
      setShowUploadModal(false)
      message.info(`开始 CDP 投稿（${selectedPaths.length} 个视频），可最小化窗口或黑屏`)
      const r = await runCdpTracked(selectedPaths)
      if (r.ok) message.success('CDP 投稿已完成')
      else message.error(`CDP 投稿失败：${r.error || '未知错误'}`)
      return
    }

    setUploading(true)
    setUploadElapsed(0)
    setUploadDone(false)
    try {
      const names = selectedPaths.map((p) => p.replace(/.*[/\\]/, ''))
      setUploadingFileNames(names)
      await window.api.uploadMergedFiles(selectedPaths)
      const startTime = Date.now()
      let pollCount = 0
      if (uploadPollRef.current) clearInterval(uploadPollRef.current)
      uploadPollRef.current = setInterval(async () => {
        pollCount++
        setUploadElapsed(Math.floor((Date.now() - startTime) / 1000))
        try {
          const done = await window.api!.checkUploadDone()
          if (done) {
            if (uploadPollRef.current) clearInterval(uploadPollRef.current)
            uploadPollRef.current = null
            setUploadDone(true)
            const list = await window.api!.getMergedFiles()
            setMergedFiles(list)
            setUploadSelectedKeys([])
          }
        } catch {
          /* ignore */
        }
        if (pollCount >= 600) {
          // 超时解锁弹窗（不卡在不可关闭的 uploading 状态）
          if (uploadPollRef.current) clearInterval(uploadPollRef.current)
          uploadPollRef.current = null
          setUploading(false)
          message.warning('等待插件完成信号超时（10 分钟），已结束本地等待，请手动确认投稿页面结果')
          void loadMergedFiles()
        }
      }, 1000)
    } catch (err) {
      message.error(getErrorMessage(err, '投稿失败'))
      setUploading(false)
    }
  }, [uploadEngine, runCdpTracked, loadMergedFiles])

  const handleDeleteUploadFile = useCallback(async (path: string) => {
    if (!window.api) return
    try {
      const r = await window.api.deleteFiles([path])
      if (r.failed.length > 0) message.warning('文件移至回收站失败，可能正在被占用')
      else message.success('已移至回收站')
      await loadMergedFiles()
    } catch (err) {
      message.error(getErrorMessage(err, '删除失败'))
    }
  }, [loadMergedFiles])

  const handleOpenUploadModal = useCallback(() => {
    void loadMergedFiles()
    setShowUploadModal(true)
  }, [loadMergedFiles])

  const handleCloseUploadModal = useCallback(() => {
    setShowUploadModal(false)
    setUploading(false)
    setUploadDone(false)
    if (uploadPollRef.current) clearInterval(uploadPollRef.current)
    uploadPollRef.current = null
  }, [])

  return {
    mergedFiles,
    loadMergedFiles,
    showUploadModal,
    uploadSelectedKeys,
    setUploadSelectedKeys,
    uploading,
    uploadElapsed,
    uploadDone,
    uploadingFileNames,
    cdpRunning,
    cdpStatusText,
    cdpElapsed,
    runCdpTracked,
    handleUpload,
    handleDeleteUploadFile,
    handleOpenUploadModal,
    handleCloseUploadModal,
  }
}

export type UploadFlowController = ReturnType<typeof useUploadFlow>
