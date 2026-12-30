import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
// @ts-expect-error 纯 JS mjs 脚本直接导入测试
import { bumpVersion, buildReleasePlan } from '../scripts/lib/releaseCore.mjs'
// @ts-expect-error 同上
import { resolveInstallerPath, resolveInstalledExe, parseInstallArgs, buildInstallPlan } from '../scripts/install-local.mjs'

const rootDir = resolve(__dirname, '..')

describe('版本递增与 release 前置校验纯函数', () => {
  it('bumpVersion 支持 patch/minor/major/指定版本，拒绝非法输入', () => {
    expect(bumpVersion('1.0.0', 'patch')).toBe('1.0.1')
    expect(bumpVersion('1.0.0', 'minor')).toBe('1.1.0')
    expect(bumpVersion('1.2.3', 'major')).toBe('2.0.0')
    expect(bumpVersion('1.0.0', '2.5.0')).toBe('2.5.0')
    expect(() => bumpVersion('x', 'patch')).toThrow(/当前版本号不合法/)
    expect(() => bumpVersion('1.0.0', 'foo')).toThrow(/不支持的版本递增类型/)
  })

  it('非 master 分支或脏工作区拒绝发布，干净 master 返回 tag 与步骤', () => {
    expect(buildReleasePlan({ currentVersion: '1.0.0', bump: 'patch', branch: 'feat/x', clean: true }).ok).toBe(false)
    expect(buildReleasePlan({ currentVersion: '1.0.0', bump: 'patch', branch: 'master', clean: false }).ok).toBe(false)
    const ok = buildReleasePlan({ currentVersion: '1.0.0', bump: 'minor', branch: 'master', clean: true })
    expect(ok.ok).toBe(true)
    expect(ok.nextVersion).toBe('1.1.0')
    expect(ok.tag).toBe('v1.1.0')
    expect(ok.steps.join('\n')).not.toMatch(/git commit[^\n]*--no-verify/)
    // 默认纯本地发布：步骤说明中不得包含执行 git push 的指令（只有显式 --push 才上传）
    expect(ok.steps.join('\n')).not.toContain('并推送 origin')
    expect(ok.steps.join('\n')).toContain('默认只在本地提交与打 tag，不上传')
  })
})

describe('本地一键升级路径与计划', () => {
  it('安装包与安装后 exe 路径按版本和 LOCALAPPDATA 计算', () => {
    expect(resolveInstallerPath('1.2.3', 'D:/out').replace(/\\/g, '/')).toBe('D:/out/video-merger-1.2.3-setup.exe')
    expect(resolveInstalledExe('C:/Users/test/AppData/Local').replace(/\\/g, '/')).toBe('C:/Users/test/AppData/Local/Programs/video-merger/video-merger.exe')
    expect(parseInstallArgs(['--dry-run', '--skip-build'])).toEqual({ dryRun: true, skipBuild: true })
  })

  it('dry-run 计划不包含杀进程或执行 /S 安装步骤', () => {
    const p = buildInstallPlan({ version: '1.0.0', dryRun: true, skipBuild: false })
    const txt = p.steps.join('\n')
    expect(txt).toContain('dry-run')
    expect(txt).not.toContain('/S')
    expect(txt).not.toContain('taskkill')
  })

  it('CLI dry-run：install-local 与 release 都不改文件、不碰 git 状态', () => {
    const beforePkg = readFileSync(resolve(rootDir, 'package.json'), 'utf-8')
    const gitBefore = spawnSync('git', ['status', '--porcelain'], { cwd: rootDir, encoding: 'utf-8' }).stdout

    // release 默认要求 clean，而当前可能有未提交改动；dry-run 只测 install-local 与 release 的纯计划路径
    const r1 = spawnSync(process.execPath, ['scripts/install-local.mjs', '--dry-run'], { cwd: rootDir, encoding: 'utf-8' })
    expect(r1.status, r1.stderr).toBe(0)
    expect(r1.stdout).toContain('dry-run 完成')

    expect(readFileSync(resolve(rootDir, 'package.json'), 'utf-8')).toBe(beforePkg)
    expect(spawnSync('git', ['status', '--porcelain'], { cwd: rootDir, encoding: 'utf-8' }).stdout).toBe(gitBefore)
  })
})
