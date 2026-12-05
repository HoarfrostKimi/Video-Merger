// 端到端验证：两个视频、一个页面、各自一个稿件。
import { runBiliUpload } from '../src/main/biliUploader'

const PROFILE = 'C:\\Users\\zxy13\\AppData\\Roaming\\video-merger\\bili-profile'
const FILES = [
  'C:\\Users\\zxy13\\AppData\\Local\\Temp\\bili-v1.mp4',
  'C:\\Users\\zxy13\\AppData\\Local\\Temp\\bili-v2.mp4',
]

async function main() {
  const t0 = Date.now()
  const result = await runBiliUpload(FILES, {
    visibility: '仅自己可见',
    userDataDir: PROFILE,
    debugPort: 9333,
  }, (m) => console.log(`${((Date.now() - t0) / 1000).toFixed(0)}s | ${m}`))
  console.log('\n===== 结果 =====')
  console.log(JSON.stringify({
    ok: result.ok, total: result.total, succeeded: result.succeeded, failed: result.failed,
    items: result.results.map((r) => ({ name: r.name, ok: r.ok, submitted: r.submitted, error: r.error, steps: r.steps.map((s) => s.step + (s.ok ? '✓' : '✗')) })),
  }, null, 2))
}
main().catch((e) => { console.error('失败:', (e as Error).message); process.exit(1) })
