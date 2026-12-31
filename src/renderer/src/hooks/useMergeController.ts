// hooks/useMergeController.ts - 合并执行：进度轮询、结果汇总与重试、合并后动作（打开目录/投稿/关 App）
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Dispatch, Key, MutableRefObject, SetStateAction } from 'react'
import { message, Modal } from 'antd'
import { computePostMergePlan } from '../../../shared/postMergePlan'
import { getErrorMessage } from '../../../shared/errorMessage'
import {
  buildMergeTasks, findDuplicateOutputTasks, computeTotalProgress, summarizeBatchResults,
  type MergeSummary,
} from '../utils/mergeTasks'
import type { AppConfigController } from './useAppConfig'
import type { CdpTrackResult } from './useUploadFlow'

const SUMMARY_STORAGE_KEY = 'vm_last_merge_summary'

function askConfirm(title: string, content: string): Promise<boolean> {
  return new Promise((resolve) => {
    Modal.confirm({
      title,
      content,
      okText: '继续',
      cancelText: '取消',
      onOk: () => resolve(true),
      onCancel: () => resolve(false)
    })
  })
}

function loadCachedSummary(): MergeSummary | null {
  try {
    const raw = sessionStorage.getItem(SUMMARY_STORAGE_KEY)
    return raw ? (JSON.parse(raw) as MergeSummary) : null
  } catch {
    return null
  }
}

export interface MergeControllerDeps {
  config: AppConfigController
  folders: FolderGroup[]
  setFolders: Dispatch<SetStateAction<FolderGroup[]>>
  selectedRowKeys: Key[]
  setSelectedRowKeys: Dispatch<SetStateAction<Key[]>>
  genMergeFileName: (folder: FolderGroup) => string
  loadMergedFiles: () => Promise<void>
  runCdpTracked: (paths: string[]) => Promise<CdpTrackResult>
  /** 会话内首次打开目录/投稿页的标记（换输入目录时由扫描工作区复位） */
  folderOpenedRef: MutableRefObject<boolean>
  websiteOpenedRef: MutableRefObject<boolean>
}

export function useMergeController({
  config, folders, setFolders, selectedRowKeys, setSelectedRowKeys,
  genMergeFileName, loadMergedFiles, runCdpTracked, folderOpenedRef, websiteOpenedRef,
}: MergeControllerDeps) {
  const {
    outputFolder, concurrency, uploadEngine, autoOpenFolder, autoOpenWebsite,
    pluginLinkage, autoCloseBrowser, autoCloseApp,
  } = config

  const [processing, setProcessing] = useState(false)
  const [progress, setProgress] = useState(0)
  const [statusText, setStatusText] = useState('')
  const [elapsedSeconds, setElapsedSeconds] = useState(0)
  const [batchProgress, setBatchProgress] = useState<Record<string, number>>({})
  const [lastMergeSummary, setLastMergeSummary] = useState<MergeSummary | null>(loadCachedSummary)

  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const pluginPollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const isMergingRef = useRef(false)

  const clearMergeTimer = useCallback(() => {
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null }
  }, [])

  // 卸载时清理定时器（不能在 handleMerge 结束时清插件完成轮询）
  useEffect(() => {
    return () => {
      if (timerRef.current) clearInterval(timerRef.current)
      if (pluginPollTimerRef.current) clearInterval(pluginPollTimerRef.current)
    }
  }, [])

  const handleCancelMerge = useCallback(async () => {
    if (!window.api) return
    try {
      const r = await window.api.cancelAllMerges()
      message.info(r.cancelled > 0 ? `已发送取消信号（${r.cancelled} 个 ffmpeg 进程），正在收尾...` : '当前没有可取消的 ffmpeg 进程（投稿任务请在浏览器确认）')
    } catch (err) {
      message.error(getErrorMessage(err, '取消失败'))
    }
  }, [])

  const handleMerge = useCallback(async (overrideKeys?: unknown) => {
    if (!window.api) return
    const targetKeys: Key[] = Array.isArray(overrideKeys) ? overrideKeys : selectedRowKeys
    if (isMergingRef.current) {
      message.warning('已有合并任务正在进行中')
      return
    }
    if (targetKeys.length === 0) {
      message.warning('请至少选择1个文件夹进行合并')
      return
    }
    if (!outputFolder) {
      message.warning('请先选择输出文件夹')
      return
    }

    isMergingRef.current = true
    setProcessing(true)
    setProgress(0)
    setElapsedSeconds(0)
    setBatchProgress({})

    try {
      // 任务构建放进 try 内：任何异常都由 finally 恢复状态
      const tasks = buildMergeTasks(targetKeys, folders, outputFolder, genMergeFileName)

      // 重名覆盖提示：合并前检查输出目录已有同名文件
      const currentFiles = await window.api.getMergedFiles()
      const dupTasks = findDuplicateOutputTasks(tasks, currentFiles)
      if (dupTasks.length > 0) {
        const ok = await askConfirm(
          `有 ${dupTasks.length} 个同名输出文件已存在`,
          `继续合并将安全替换这 ${dupTasks.length} 个旧文件（不会先删原文件）：${dupTasks.slice(0, 3).map((t) => t.outputPath.split(/[\\/]/).pop()).join('、')}${dupTasks.length > 3 ? ' 等' : ''}。是否继续？`
        )
        if (!ok) return
      }

      timerRef.current = setInterval(async () => {
        setElapsedSeconds((prev) => prev + 1)
        try {
          const p = await window.api!.getBatchProgress()
          setBatchProgress(p)
          const totalProgress = computeTotalProgress(p)
          if (totalProgress !== null) setProgress(totalProgress)
        } catch {
          /* 轮询失败忽略 */
        }
      }, 1000)

      setStatusText(`正在并行合并 ${tasks.length} 个分组（并发数: ${Math.min(4, concurrency)}）`)
      const results = await window.api.batchMergeVideos(tasks, Math.min(4, concurrency))

      const r = summarizeBatchResults(tasks.length, results)
      const { successCount, successKeys, partialCount, failures } = r
      for (const w of r.warnings) message.warning(w)

      setFolders((prev) => prev.filter((f) => !successKeys.includes(f.key)))
      setSelectedRowKeys((prev) => prev.filter((k) => !successKeys.includes(k as string)))
      setProgress(r.progressPercent)
      setStatusText('')

      const summary: MergeSummary = r.summary
      setLastMergeSummary(summary)
      try { sessionStorage.setItem(SUMMARY_STORAGE_KEY, JSON.stringify(summary)) } catch { /* ignore */ }
      void loadMergedFiles()

      if (summary.failCount > 0) {
        message.warning(`合并完成：成功 ${successCount} 组，失败 ${failures.length} 组（下方结果区可查看原因/重试）`)
      }

      // 合并完成后自动动作（统一由 computePostMergePlan 决策；会话首次触发仍由 ref 控制）
      if (successCount > 0) {
        try {
          const plan = computePostMergePlan({
            context: 'manual',
            uploadEngine,
            autoOpenFolder,
            outputFolder,
            autoOpenWebsite,
            pluginLinkage,
            autoCloseBrowser,
            autoCloseApp,
            successCount,
          })
          if (plan.openFolder && !folderOpenedRef.current && outputFolder) {
            await window.api.openDirectory(outputFolder)
            folderOpenedRef.current = true
          }
          if (plan.mode !== 'none' && !websiteOpenedRef.current) {
            const successTasks = tasks.filter((t) => successKeys.includes(t.taskId))
            if (plan.mode === 'cdpUpload') {
              const paths = successTasks.map((t) => t.outputPath)
              // 立即结束“合并中”展示，切换为独立 CDP 投稿状态条
              clearMergeTimer()
              setProcessing(false)
              setStatusText('')
              message.info(`开始 CDP 投稿（${paths.length} 个视频），可最小化窗口或黑屏`)
              const cdpRes = await runCdpTracked(paths)
              if (cdpRes.ok) {
                websiteOpenedRef.current = true
                message.success(`CDP 投稿完成（${paths.length} 个文件已提交）`)
                if (plan.closeAppOnDone) await window.api.forceQuit()
              } else {
                message.error(`CDP 投稿失败：${cdpRes.error || '未知错误'}（不会自动关闭 App）`)
              }
            } else if (plan.openWebsite) {
              let fileUrls: string[] = []
              if (plan.passFilesToExtension) {
                fileUrls = await window.api.registerFilesForServe(successTasks.map((t) => t.outputPath))
              }
              const linked = plan.passFilesToExtension && fileUrls.length > 0
              let bilibiliUrl = 'https://member.bilibili.com/platform/upload/video/frame'
              if (fileUrls.length > 0) {
                bilibiliUrl += '?autoFiles=' + fileUrls.map((u) => encodeURIComponent(u)).join(',')
              }

              let prevHwnd = 0
              if (linked && plan.minimizeBrowser) {
                prevHwnd = await window.api.getForegroundWindow()
              }

              await window.api.openExternal(bilibiliUrl)
              websiteOpenedRef.current = true
              if (linked && plan.minimizeBrowser) {
                window.api.minimizeBrowser(prevHwnd)
              }

              if (linked && plan.pollPluginDone) {
                let pollCount = 0
                const maxPoll = 600 // 10 分钟（与 fileServer 10 分钟超时对齐）
                if (pluginPollTimerRef.current) clearInterval(pluginPollTimerRef.current)
                pluginPollTimerRef.current = setInterval(async () => {
                  pollCount++
                  try {
                    const done = await window.api!.checkUploadDone()
                    if (done) {
                      if (pluginPollTimerRef.current) clearInterval(pluginPollTimerRef.current)
                      pluginPollTimerRef.current = null
                      if (plan.closeAppOnDone) {
                        await window.api!.forceQuit()
                      }
                    }
                  } catch {
                    /* ignore */
                  }
                  if (pollCount >= maxPoll) {
                    if (pluginPollTimerRef.current) clearInterval(pluginPollTimerRef.current)
                    pluginPollTimerRef.current = null
                    message.info('等待插件完成信号超时（10 分钟），已停止自动关闭检测，请手动确认投稿状态')
                  }
                }, 1000)
              }
            }
          }
        } catch (err) {
          message.error(`自动打开投稿/上传失败：${getErrorMessage(err, '未知错误')}`)
        }
      }

      if (failures.length === 0) {
        message.success(`合并完成！共处理 ${successCount} 组${partialCount ? `（其中 ${partialCount} 组有跳过分段，见提示）` : ''}`)
      }
    } catch (err) {
      message.error(`批量合并失败: ${getErrorMessage(err, '未知错误')}`)
    } finally {
      clearMergeTimer()
      isMergingRef.current = false
      setProcessing(false)
    }
  }, [
    selectedRowKeys, folders, outputFolder, genMergeFileName, concurrency, loadMergedFiles,
    uploadEngine, autoCloseApp, autoOpenWebsite, autoOpenFolder, pluginLinkage, autoCloseBrowser,
    clearMergeTimer, runCdpTracked, setFolders, setSelectedRowKeys, folderOpenedRef, websiteOpenedRef,
  ])

  const handleRetryFailed = useCallback(() => {
    if (!lastMergeSummary || lastMergeSummary.failures.length === 0) return
    const keys = lastMergeSummary.failures.map((f) => f.key).filter((k) => folders.some((f) => f.key === k))
    if (keys.length === 0) {
      message.warning('失败分组已不在当前列表中，请先点击「扫描视频」刷新后再重试')
      return
    }
    void handleMerge(keys)
  }, [lastMergeSummary, folders, handleMerge])

  const handleCopyFailureReasons = useCallback(() => {
    if (!lastMergeSummary) return
    const text = lastMergeSummary.failures.map((f) => `${f.folderName}\n  ${f.error}`).join('\n')
    navigator.clipboard.writeText(text || '本轮没有失败项').then(
      () => message.success('已复制失败原因到剪贴板'),
      () => message.error('复制失败（剪贴板权限不可用）')
    )
  }, [lastMergeSummary])

  const dismissSummary = useCallback(() => {
    setLastMergeSummary(null)
    try { sessionStorage.removeItem(SUMMARY_STORAGE_KEY) } catch { /* ignore */ }
  }, [])

  const handleClickMerge = useCallback(() => { void handleMerge() }, [handleMerge])

  return {
    processing,
    progress,
    statusText,
    elapsedSeconds,
    batchProgress,
    lastMergeSummary,
    handleMerge,
    handleClickMerge,
    handleRetryFailed,
    handleCopyFailureReasons,
    handleCancelMerge,
    dismissSummary,
  }
}

export type MergeController = ReturnType<typeof useMergeController>
