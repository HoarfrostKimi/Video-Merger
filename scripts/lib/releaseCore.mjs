// scripts/lib/releaseCore.mjs - 版本递增与发布计划纯函数（无文件/git 副作用，方便单测）

const SEMVER_RE = /^\d+\.\d+\.\d+$/

export function bumpVersion(current, bump = 'patch') {
  const cur = String(current || '').trim()
  if (!SEMVER_RE.test(cur)) throw new Error(`当前版本号不合法: ${current}`)
  if (SEMVER_RE.test(bump)) return bump

  const [maj, min, pat] = cur.split('.').map(Number)
  switch (bump) {
    case 'major': return `${maj + 1}.0.0`
    case 'minor': return `${maj}.${min + 1}.0`
    case 'patch': return `${maj}.${min}.${pat + 1}`
    default: throw new Error(`不支持的版本递增类型「${bump}」（可选 patch | minor | major 或具体 x.y.z）`)
  }
}

/** 生成发布计划（先做前置校验，不修改任何文件） */
export function buildReleasePlan({ currentVersion, bump = 'patch', branch, clean }) {
  if (branch !== 'master') {
    return { ok: false, error: `release 必须在 master 分支执行（当前分支: ${branch || '未知'}）。请先切回 master 或合并后再发布。` }
  }
  if (!clean) {
    return { ok: false, error: '工作区还有未提交的改动，请先 commit 干净后再发布（release 不会把无关改动混进版本提交）。' }
  }
  let nextVersion
  try {
    nextVersion = bumpVersion(currentVersion, bump)
  } catch (e) {
    return { ok: false, error: e.message }
  }
  return {
    ok: true,
    currentVersion,
    nextVersion,
    tag: `v${nextVersion}`,
    steps: [
      '运行质量门禁：npm test、npm run typecheck',
    '预打安装包并做白名单内容校验：npm run dist 与 npm run verify:pack（通过后才打版本 tag）',
      `更新 package.json 与 package-lock.json 版本号为 ${nextVersion}（npm version --no-git-tag-version）`,
      '同步 bilibili-extension/manifest.json 的 version 并校验扩展 dist 一致性',
      '将 CHANGELOG.md 的 [Unreleased] 自动归档为版本小节（若为空则拒绝发版）',
      `git commit -m "chore(release): v${nextVersion}"（保留默认 git 钩子）`,
      `打标签 git tag ${`v${nextVersion}`} 并推送 origin master + 标签（传 --no-push 则只本地提交）`,
    ],
  }
}
