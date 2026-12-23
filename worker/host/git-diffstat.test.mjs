// worker/host/git-diffstat.mjs 单测：node:child_process 整体 mock（绝不真跑 git），覆盖
// spawnGit 的 --shortstat 口径（trim / 空输出与失败都归 null / 非零退出带 stderr）、
// 超时用 SIGKILL 真终止子进程（PRD §2.4）与 allowLocalDirectGit 闸门：关掉要返回可见的拒绝文案
// （不是 null 的静默留白）且不碰 spawn。

import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { spawnSpy } = vi.hoisted(() => ({ spawnSpy: vi.fn() }))
vi.mock('node:child_process', () => ({ spawn: spawnSpy }))

const { DEFAULT_GIT_DIFF_STAT_TIMEOUT_MS, createGitDiffStat } = await import('./git-diffstat.mjs')
const { DIRECT_GIT_SETTING_KEY, bindDirectGitPolicy, createDirectGitPolicy } =
  await import('./direct-git-policy.mjs')

const WT = 'D:/wt/agent-T-1'

/** 造一个 spawn 返回的假子进程：监听器装好后（下一轮 tick）再吐数据并 close。 */
function fakeChild({ stdout = '', stderr = '', code = 0, emitError = null } = {}) {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = vi.fn()
  setTimeout(() => {
    if (stdout !== '') child.stdout.emit('data', stdout)
    if (stderr !== '') child.stderr.emit('data', stderr)
    if (emitError) child.emit('error', emitError)
    else child.emit('close', code)
  }, 0)
  return child
}

/** 挂起版假子进程：自己不会吐数据也不会 close，只等超时路径去 kill（PRD §2.4）。 */
function hangingChild() {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = vi.fn(() => true)
  return child
}

/** 默认执行器（spawnGit）走假 spawn：断言 argv/cwd，同时证明「没跑 git」。 */
function spawnOnce(result = {}) {
  spawnSpy.mockImplementation(() => fakeChild(result))
  return spawnSpy
}

// 不依赖用例顺序：任何时刻未显式 stub 的 spawn 都返回「无输出、退出码 0」。
spawnSpy.mockImplementation(() => fakeChild())

afterEach(() => {
  spawnSpy.mockReset()
  spawnSpy.mockImplementation(() => fakeChild())
  bindDirectGitPolicy(null)
})

describe('spawnGit 默认执行器', () => {
  it('runGit 走 spawn("git", ["diff","--shortstat","main...HEAD"], { cwd, windowsHide })，结果 trim 后返回', async () => {
    const getDiffStat = createGitDiffStat()
    spawnOnce({ stdout: ' 2 files changed, 10 insertions(+), 1 deletion(-)\n' })
    expect(await getDiffStat({ worktreePath: WT, base: 'main' })).toBe(
      '2 files changed, 10 insertions(+), 1 deletion(-)'
    )
    expect(spawnSpy).toHaveBeenCalledTimes(1)
    const [file, args, options] = spawnSpy.mock.calls[0]
    expect(file).toBe('git')
    expect(args).toEqual(['diff', '--shortstat', 'main...HEAD'])
    expect(options).toEqual({ cwd: WT, windowsHide: true })
  })

  it('空输出（无差异）/ 非零退出 / spawn 抛错 / 缺 worktreePath / base 非法 → null，绝不抛', async () => {
    expect(await createGitDiffStat()({ worktreePath: WT, base: 'main' })).toBeNull() // 默认 mock：无输出、退出 0
    spawnOnce({ code: 128, stderr: 'fatal: not a git repository' })
    expect(await createGitDiffStat()({ worktreePath: WT, base: 'main' })).toBeNull()
    spawnSpy.mockImplementation(() => {
      throw new Error('git 不在 PATH')
    })
    expect(await createGitDiffStat()({ worktreePath: WT, base: 'main' })).toBeNull()
    for (const bad of [
      { worktreePath: '', base: 'main' },
      { worktreePath: WT, base: null },
      { worktreePath: WT, base: '-oExec' },
      { worktreePath: WT, base: 'main feature' }
    ]) {
      spawnSpy.mockClear()
      expect(await createGitDiffStat()(bad)).toBeNull()
      expect(spawnSpy).not.toHaveBeenCalled()
    }
  })

  it('注入 runGit 时不走 spawn；超时口径由 timeoutMs 传给执行器', async () => {
    const runGit = vi.fn(async () => '1 file changed')
    expect(
      await createGitDiffStat({ runGit, timeoutMs: 1234 })({ worktreePath: WT, base: 'main' })
    ).toBe('1 file changed')
    expect(runGit).toHaveBeenCalledWith(['diff', '--shortstat', 'main...HEAD'], {
      cwd: WT,
      timeoutMs: 1234
    })
    expect(spawnSpy).not.toHaveBeenCalled()
  })

  it('runGit 非函数 / timeoutMs 非正数：同步 TypeError', () => {
    expect(() => createGitDiffStat({ runGit: 'nope' })).toThrow(TypeError)
    expect(() => createGitDiffStat({ timeoutMs: 0 })).toThrow(TypeError)
    expect(() => createGitDiffStat({ directGit: {} })).toThrow(TypeError)
    expect(DEFAULT_GIT_DIFF_STAT_TIMEOUT_MS).toBe(5000)
  })

  // PRD §2.4：旧代码 `child.kill('kill')` 在 Node 里直接抛 ERR_UNKNOWN_SIGNAL（被 try 吞掉），
  // 于是「超时」只 reject 了 promise，git 进程照跑到底——快照组装被一个后台孤儿进程拖着。
  it('超时：用受支持的 SIGKILL 终止子进程，执行器 reject 后归一为 null', async () => {
    let child = null
    spawnSpy.mockImplementation(() => {
      child = hangingChild()
      return child
    })
    const text = await createGitDiffStat({ timeoutMs: 25 })({ worktreePath: WT, base: 'main' })
    expect(text).toBeNull()
    expect(child.kill).toHaveBeenCalledTimes(1)
    expect(child.kill.mock.calls[0][0]).toBe('SIGKILL')
  })

  it('子进程按时退出 → 定时器已清，超时后不再补 kill', async () => {
    let child = null
    spawnSpy.mockImplementation(() => {
      child = hangingChild()
      setTimeout(() => {
        // 数据与 close 都在监听器装好之后吐（spawnGit 是 spawn 返回后才 on('data')）。
        child.stdout.emit('data', '1 file changed\n')
        child.emit('close', 0)
      }, 0)
      return child
    })
    expect(await createGitDiffStat({ timeoutMs: 50 })({ worktreePath: WT, base: 'main' })).toBe(
      '1 file changed'
    )
    expect(child.kill).not.toHaveBeenCalled()
    // 旧实现里这条 wait 会等到超时点，验证 clearTimeout 真的把定时器撤了（否则超时后补一刀 kill）。
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(child.kill).not.toHaveBeenCalled()
  })
})

describe('allowLocalDirectGit 闸门（PRD §4 隔离）', () => {
  it('关掉 → 返回点名设置的拒绝文案，runGit 不调用', async () => {
    const runGit = vi.fn(async () => '1 file changed')
    const getDiffStat = createGitDiffStat({
      runGit,
      directGit: createDirectGitPolicy({ readSetting: () => false })
    })
    const text = await getDiffStat({ worktreePath: WT, base: 'main' })
    expect(text).toContain(DIRECT_GIT_SETTING_KEY)
    expect(text).toContain('PRD §4')
    expect(text).not.toContain('\n') // 它是看板统计格里的一行摘要，不能塞长文案
    expect(runGit).not.toHaveBeenCalled()
  })

  it('关掉时先于参数校验：缺 worktree/base 也说拒绝，不静默 null', async () => {
    const getDiffStat = createGitDiffStat({
      runGit: vi.fn(async () => 'x'),
      directGit: createDirectGitPolicy({ readSetting: () => false })
    })
    expect(await getDiffStat({ worktreePath: '', base: null })).toContain(DIRECT_GIT_SETTING_KEY)
    expect(spawnSpy).not.toHaveBeenCalled()
  })

  it('开着 → 行为不变（默认未接线按开）', async () => {
    spawnOnce({ stdout: '2 files changed\n' })
    expect(await createGitDiffStat()({ worktreePath: WT, base: 'main' })).toBe('2 files changed')
    expect(spawnSpy).toHaveBeenCalledTimes(1)
  })

  it('设置读失败 → 按开：git 照常跑（快照组装不能被设置面打崩）', async () => {
    spawnOnce({ stdout: '3 files changed\n' })
    const getDiffStat = createGitDiffStat({
      directGit: createDirectGitPolicy({
        readSetting: () => {
          throw new Error('capability_denied')
        }
      })
    })
    expect(await getDiffStat({ worktreePath: WT, base: 'main' })).toBe('3 files changed')
    expect(spawnSpy).toHaveBeenCalledTimes(1)
  })

  it('未注入 directGit 时走模块级绑定：bind 一次即拒绝，且不回退到别处跑 git', async () => {
    bindDirectGitPolicy(() => false)
    expect(await createGitDiffStat()({ worktreePath: WT, base: 'main' })).toContain(
      DIRECT_GIT_SETTING_KEY
    )
    expect(spawnSpy).not.toHaveBeenCalled()
    bindDirectGitPolicy(null)
    spawnOnce({ stdout: '4 files changed\n' })
    expect(await createGitDiffStat()({ worktreePath: WT, base: 'main' })).toBe('4 files changed')
  })
})
