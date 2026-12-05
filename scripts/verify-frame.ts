// 联调：验证 ffmpeg 截帧（4:3 + 16:9）
import { captureCoverFrames, cleanupFrames } from '../src/main/biliUploader/frame'
import { statSync } from 'fs'

const log = (m: string) => console.log('[frame]', m)

async function main() {
  const video = process.argv[2]
  if (!video) throw new Error('用法: node out-verify-frame.cjs <视频路径>')

  const t0 = Date.now()
  const r = await captureCoverFrames(video)
  log(`截帧成功，耗时 ${Date.now() - t0}ms，时间点 ${r.atSeconds.toFixed(2)}s`)
  for (const [label, f] of [['4:3', r.ratio43], ['16:9', r.ratio169]] as const) {
    log(`  ${label}: ${f} (${(statSync(f).size / 1024).toFixed(1)}KB)`)
  }
  cleanupFrames(r.ratio43, r.ratio169)
  log('✓ 截帧验证通过（临时文件已清理）')
}

main().catch((e) => { console.error('[frame] 失败:', e); process.exit(1) })
