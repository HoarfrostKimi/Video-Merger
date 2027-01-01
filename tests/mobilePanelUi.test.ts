import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { JSDOM } from 'jsdom'

const htmlTemplate = readFileSync(resolve(process.cwd(), 'src/main/mobilePanel.html'), 'utf-8')
const clientScript = readFileSync(resolve(process.cwd(), 'src/main/mobilePanel.client.js'), 'utf-8')

describe('主进程构建约束', () => {
  it('不通过 ?raw 导入 node_modules 依赖（electron-vite 会 externalize 成运行时 require 导致启动崩溃）', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/main/controlServer.ts'), 'utf-8')
    expect(src).not.toMatch(/from\s+['"][^'"]*\?raw['"]/)
    expect(src).toContain("join('node_modules', 'mpegts.js', 'dist', 'mpegts.js')")
  })
})

function buildHtml(): string {
  return htmlTemplate.replace('__MOBILE_PANEL_SCRIPT__', clientScript)
}

const GROUPS = [
  {
    key: '2026-12-31_A',
    folderName: '2026-12-31_A',
    fileCount: 2,
    totalSize: 30 * 1024 * 1024,
    date: '2026-12-31',
    title: 'A',
    files: [
      { name: '2026-12-31_A_PART001.flv', path: 'D:/in/2026-12-31_A_PART001.flv', size: 10 * 1024 * 1024 },
      { name: '2026-12-31_A_PART002.flv', path: 'D:/in/2026-12-31_A_PART002.flv', size: 20 * 1024 * 1024 }
    ]
  }
]

interface MockState {
  status: 'idle' | 'scanning' | 'merging' | 'uploading'
  mergedFilesCount: number
}

async function createPanel(state: MockState) {
  const dom = new JSDOM(buildHtml(), {
    runScripts: 'dangerously',
    url: 'http://127.0.0.1:9820/',
    pretendToBeVisual: true,
    beforeParse(window) {
      const json = (data: unknown, status = 200) => Promise.resolve({
        ok: status >= 200 && status < 300,
        status,
        json: () => Promise.resolve(data),
        text: () => Promise.resolve(JSON.stringify(data)),
        headers: { get: () => null }
      } as unknown as Response)
      window.HTMLMediaElement.prototype.play = function() { return Promise.resolve() }
      window.HTMLMediaElement.prototype.pause = function() { /* jsdom 无实现 */ }
      window.HTMLMediaElement.prototype.load = function() { /* jsdom 无实现 */ }
      window.fetch = ((input: unknown) => {
        const url = String(input)
        if (url.startsWith('/api/auth-status')) return json({ needPassword: false, valid: true })
        if (url.startsWith('/api/media-ticket')) return json({ ticket: 'TK', ttlMs: 600000 })
        if (url.startsWith('/api/status')) {
          return json({
            status: state.status,
            mergePercent: state.status === 'merging' ? 42 : 0,
            currentMergeTask: state.status === 'merging' ? 'A' : '',
            mergeTotalTasks: 1,
            mergeConcurrency: 1,
            uploadDone: false,
            mergedFilesCount: state.mergedFilesCount,
            uploadFileNames: []
          })
        }
        if (url.startsWith('/api/scan')) return json({ groups: GROUPS })
        if (url.startsWith('/api/groups')) return json({ groups: GROUPS })
        if (url.startsWith('/api/merged-files')) {
          return json({ files: [{ name: 'A_2026-12-31_120000.mp4', mtime: Date.now() }] })
        }
        if (url.startsWith('/api/config')) return json({ maxIntervalHours: 2.5, concurrency: 3 })
        if (url.startsWith('/api/recorder/overview')) return json({ rooms: { total: 1, living: 0, recording: 0, monitoring: 1 } })
        if (url.startsWith('/api/recorder/rooms')) return json({ list: [] })
        if (url.includes('/api/recorder/videos/vid1/segments')) {
          return json({
            mode: 'segments',
            id: 'vid1',
            totalSec: 120,
            segments: [
              { index: 0, name: 'vid1-0.mp4', url: '/api/recorder/media/raw/vid1?file=0', container: 'mp4', size: 1024, durationSec: 60 },
              { index: 1, name: 'vid1-1.mp4', url: '/api/recorder/media/raw/vid1?file=1', container: 'mp4', size: 1024, durationSec: 60 }
            ]
          })
        }
        if (url.startsWith('/api/recorder/videos?')) return json({ list: [{ id: 'vid1', title: '测试录像', owner: '测试主播' }], total: 1 })
        if (url.startsWith('/api/recorder/videos')) return json({ list: [], total: 0 })
        if (url.startsWith('/api/recorder/events')) return Promise.resolve({ ok: false, status: 500, body: null } as unknown as Response)
        return json({})
      }) as typeof window.fetch
    }
  })
  const w = dom.window
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  await wait(420) // 等 auth-status → showMain → doScan 完成
  return { dom, w, wait }
}

describe('手机面板 UI 结构与交互（jsdom 冒烟）', () => {
  it('默认进入工作台；空闲时状态卡隐藏且不出现「待投稿」常驻文案；已合并角标显示数量', async () => {
    const state: MockState = { status: 'idle', mergedFilesCount: 3 }
    const { dom, w } = await createPanel(state)
    try {
      expect(w.document.getElementById('mainPage')!.classList.contains('hidden')).toBe(false)
      expect(w.document.getElementById('tabGroups')!.classList.contains('hidden')).toBe(false)
      expect(w.document.getElementById('tabRecording')!.classList.contains('hidden')).toBe(true)
      expect(w.document.getElementById('tabUpload')!.classList.contains('hidden')).toBe(true)
      expect(w.document.getElementById('appTitle')!.textContent).toBe('工作台')
      // 空闲时状态卡隐藏，不再每个页面顶部挂「空闲 / 已合并 N 个文件待投稿」
      expect(w.document.getElementById('statusCard')!.classList.contains('hidden')).toBe(true)
      expect(w.document.body.textContent || '').not.toContain('个文件待投稿')
      // 已合并数量改用底部导航角标展示
      const badge = w.document.getElementById('mergedBadge')!
      expect(badge.textContent).toBe('3')
      expect(badge.classList.contains('hidden')).toBe(false)
      // 底部操作栏只在工作台显示
      expect(w.document.getElementById('bottomBar')!.classList.contains('hidden')).toBe(false)
      // 默认工作台已加载分组
      expect(w.document.getElementById('groupList')!.textContent || '').toContain('2026-12-31_A')
    } finally {
      dom.window.close()
    }
  })

  it('工作台分组可展开查看分段并点「合并此组」（取消确认不发起合并）；扫描/合并进行中才显示进度卡', async () => {
    const state: MockState = { status: 'merging', mergedFilesCount: 1 }
    const { dom, w, wait } = await createPanel(state)
    const wAny = w as unknown as Record<string, any>
    try {
      // 合并中：进度卡显示且进度文案正确
      expect(w.document.getElementById('statusCard')!.classList.contains('hidden')).toBe(false)
      expect(w.document.getElementById('statusText')!.textContent).toContain('合并中')
      expect(w.document.getElementById('progressText')!.textContent).toBe('42%')

      // 回到空闲：进度卡再次隐藏
      state.status = 'idle'
      await wAny.updateStatus()
      expect(w.document.getElementById('statusCard')!.classList.contains('hidden')).toBe(true)

      // 点击分组 → 展开分段列表（对齐桌面端待合并列表）
      const info = w.document.querySelector('#groupList .group-info') as HTMLElement
      info.dispatchEvent(new w.MouseEvent('click', { bubbles: true }))
      const detail = w.document.querySelector('#groupList .group-detail')
      expect(detail).toBeTruthy()
      expect(detail!.textContent || '').toContain('2026-12-31_A_PART001.flv')
      expect(detail!.textContent || '').toContain('10.0 MB')

      // 单组合并按钮走二次确认（这里取消，不发请求）
      let confirmCalled = 0
      w.confirm = () => { confirmCalled++; return false }
      const mergeBtn = w.document.querySelector('#groupList [data-merge-key]') as HTMLElement
      mergeBtn.dispatchEvent(new w.MouseEvent('click', { bubbles: true }))
      await wait(30)
      expect(confirmCalled).toBe(1)
    } finally {
      dom.window.close()
    }
  })

  it('底部导航切换：录播含房间管理/录像回放子页签，已合并页加载文件列表，标题与操作栏随页面切换', async () => {
    const state: MockState = { status: 'idle', mergedFilesCount: 2 }
    const { dom, w, wait } = await createPanel(state)
    const wAny = w as unknown as Record<string, any>
    try {
      wAny.switchTab('recording')
      expect(w.document.getElementById('tabRecording')!.classList.contains('hidden')).toBe(false)
      expect(w.document.getElementById('tabRooms')!.classList.contains('hidden')).toBe(false)
      expect(w.document.getElementById('tabVideos')!.classList.contains('hidden')).toBe(true)
      expect(w.document.getElementById('appTitle')!.textContent).toBe('录播')
      // 录播 / 已合并 / 设置页不显示工作台的底部合并操作栏
      expect(w.document.getElementById('bottomBar')!.classList.contains('hidden')).toBe(true)

      wAny.switchRecSubTab('videos')
      expect(w.document.getElementById('tabVideos')!.classList.contains('hidden')).toBe(false)
      expect(w.document.getElementById('tabRooms')!.classList.contains('hidden')).toBe(true)
      await wait(30)
      expect(w.document.getElementById('recVideosList')!.textContent || '').toContain('测试录像')
      // 录像搜索：搜不到时列表为空，清空后恢复
      wAny.onRecVideoSearch('不存在的关键词')
      expect(w.document.getElementById('recVideosList')!.textContent || '').toContain('没有符合条件')
      wAny.onRecVideoSearch('')

      wAny.switchTab('upload')
      await wait(40)
      expect(w.document.getElementById('tabUpload')!.classList.contains('hidden')).toBe(false)
      expect(w.document.getElementById('appTitle')!.textContent).toBe('已合并')
      expect(w.document.getElementById('uploadFileList')!.textContent || '').toContain('A (2026-12-31 12:00)')
      // 旧版状态卡里的「投稿状态区」已搬到已合并页
      expect(w.document.getElementById('tabUpload')!.contains(w.document.getElementById('uploadStatusArea'))).toBe(true)

      wAny.switchTab('settings')
      await wait(30)
      expect(w.document.getElementById('tabSettings')!.classList.contains('hidden')).toBe(false)
      expect(w.document.getElementById('appTitle')!.textContent).toBe('设置')

      wAny.switchTab('groups')
      expect(w.document.getElementById('bottomBar')!.classList.contains('hidden')).toBe(false)
      expect(w.document.getElementById('appTitle')!.textContent).toBe('工作台')
    } finally {
      dom.window.close()
    }
  })

  it('已合并预览改为页内卡片：不遮挡顶部/底部导航、不锁页面滚动，可正常关闭', async () => {
    const state: MockState = { status: 'idle', mergedFilesCount: 0 }
    const { dom, w, wait } = await createPanel(state)
    const wAny = w as unknown as Record<string, any>
    try {
      wAny.switchTab('upload')
      await wait(40)
      expect(w.document.getElementById('videoPlayerOverlay')).toBeNull()
      wAny.openVideoPreview('A_2026-12-31_120000.mp4')
      await wait(50)
      const card = w.document.getElementById('uploadPreviewCard')!
      expect(card.classList.contains('hidden')).toBe(false)
      expect(w.document.getElementById('videoPlayerTitle')!.textContent).toBe('A (2026-12-31 12:00)')
      expect(w.document.getElementById('videoPlayer')!.getAttribute('src')).toBe(
        '/api/video-stream?name=A_2026-12-31_120000.mp4&mt=TK'
      )
      // 不再锁页面滚动（旧版全屏浮层会设 body overflow hidden 挡住整页）
      expect(w.document.body.style.overflow).not.toBe('hidden')
      wAny.closeVideoPreview()
      expect(card.classList.contains('hidden')).toBe(true)
      expect(w.document.getElementById('videoPlayer')!.hasAttribute('src')).toBe(false)
    } finally {
      dom.window.close()
    }
  })

  it('录像回放优先走分段秒开：加载 segments → 直连第 1 段 → 下一段 / 倍速；关闭后复位', async () => {
    const state: MockState = { status: 'idle', mergedFilesCount: 0 }
    const { dom, w, wait } = await createPanel(state)
    const wAny = w as unknown as Record<string, any>
    try {
      wAny.openRecPlayer('vid1')
      await wait(60)
      const video = w.document.getElementById('recPlayer') as HTMLVideoElement
      expect(w.document.getElementById('recPlayerOverlay')!.classList.contains('open')).toBe(true)
      // 回放已改为页内卡片：不锁页面滚动/不遮挡界面
      expect(w.document.body.style.overflow).not.toBe('hidden')
      // 分段地址必须是绝对地址（mpegts Worker 内无法用相对路径解析 blob: 基址）
      expect(video.getAttribute('src')).toBe('http://127.0.0.1:9820/api/recorder/media/raw/vid1?file=0&mt=TK')
      expect(video.classList.contains('ready')).toBe(true)
      expect(w.document.getElementById('recPlayerInfo')!.textContent).toBe('第 1/2 段 · 总时长 2:00')
      // 自绘控制条：整场统一时间轴（两段各 60s → 总 2:00），不依赖坏掉的 video.duration
      expect(w.document.getElementById('recPlayerTime')!.textContent).toBe('0:00 / 2:00')

      // 「点到哪里看哪里」：拖到整场 75%（90s）→ 落在第 2 段（60~120s）的 30s 处
      wAny.recPlayerSeekPreview('750')
      expect(w.document.getElementById('recPlayerTime')!.textContent).toBe('1:30 / 2:00')
      wAny.recPlayerSeekCommit('750')
      await wait(40)
      expect(video.getAttribute('src')).toBe('http://127.0.0.1:9820/api/recorder/media/raw/vid1?file=1&mt=TK')
      expect(w.document.getElementById('recPlayerInfo')!.textContent).toBe('第 2/2 段 · 总时长 2:00')
      const wRec = w as unknown as { recSeg: { loaded: boolean; index: number; segments: Array<{ durationSec: number }> } }
      expect(wRec.recSeg.index).toBe(1)
      // 回到整场 10%（12s）→ 落在第 1 段 12s 处（跨段回跳）
      wAny.recPlayerSeekCommit('100')
      await wait(40)
      expect(video.getAttribute('src')).toBe('http://127.0.0.1:9820/api/recorder/media/raw/vid1?file=0&mt=TK')
      expect(wRec.recSeg.index).toBe(0)

      // 分段清单时长是权威值：即便 video.duration 被写成 1193 小时也不影响整场进度
      Object.defineProperty(video, 'duration', { configurable: true, get: () => 4294971.7 })
      expect(w.document.getElementById('recPlayerTime')!.textContent).toBe('0:00 / 2:00')

      wAny.recPlayerNext()
      await wait(40)
      expect(video.getAttribute('src')).toBe('http://127.0.0.1:9820/api/recorder/media/raw/vid1?file=1&mt=TK')
      wRec.recSeg.loaded = true
      wAny.recPlayerAdvanceSegment() // 最后一段到点结束：置 finished、清理进度
      await wait(20)
      expect(wRec.recSeg).toBeTruthy()
      expect(w.document.getElementById('recPlayerPlayBtn')!.textContent).toBe('▶')

      wAny.recPlayerCycleRate()
      expect(w.document.getElementById('recPlayerRate')!.textContent).toBe('1.3×')

      wAny.closeRecPlayer()
      expect(w.document.getElementById('recPlayerOverlay')!.classList.contains('open')).toBe(false)
      expect(video.hasAttribute('src')).toBe(false)
      expect(w.document.getElementById('recPlayerInfo')!.textContent).toBe('—')
      expect((w.document.getElementById('recPlayerSeek') as HTMLInputElement).value).toBe('0')
    } finally {
      dom.window.close()
    }
  })
})
