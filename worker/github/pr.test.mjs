// worker/github/pr.mjs 单测：mock fetch / execFile 覆盖 push+POST 成功路径、HTTP 4xx/5xx、
// 网络失败、push 失败、参数校验（缺 token / 缺 worktreePath / 非法 repo / 超 70 字标题），
// 并逐条断言 token 不出现在 argv / JSON body / 错误消息里（凭据只走子进程 env GH_TOKEN），
// 以及 allowLocalDirectGit 闸门：关掉时 push 与 POST 都不发生。

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  MAX_PR_TITLE_LENGTH,
  buildPrBody,
  clampPrTitle,
  createPullRequest,
  parseIssueRef
} from './pr.mjs'
import {
  DIRECT_GIT_SETTING_KEY,
  bindDirectGitPolicy,
  createDirectGitPolicy
} from '../host/direct-git-policy.mjs'

const TOKEN = 'ghs_supersecret_token_value'
const WORKTREE = 'D:/worktrees/DeepTutor-agent-T-31'

const BASE_INPUT = {
  token: TOKEN,
  upstreamRepo: 'HKUDS/DeepTutor',
  forkRepo: 'wmym/DeepTutor',
  headBranch: 'fleet-agent/agent-T-31',
  baseBranch: 'dev',
  title: '修复派发竞态',
  body: 'Fixes #12\n\n改动说明',
  worktreePath: WORKTREE
}

/** push 成功（execFile resolve）的默认 mock。 */
function fakeExecFile() {
  return vi.fn(async () => ({ stdout: '', stderr: '' }))
}

/** fetch mock：按 status 返回 JSON。 */
function fakeFetch({
  status = 201,
  payload = { number: 42, html_url: 'https://github.com/HKUDS/DeepTutor/pull/42' }
} = {}) {
  return vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(payload)
  }))
}

/** 组装注入了 mock 的 createPullRequest。 */
function build({
  execFile = fakeExecFile(),
  fetch = fakeFetch(),
  apiBase = 'https://api.github.test',
  directGit = undefined
} = {}) {
  const fn = createPullRequest({ fetch, execFile, apiBase, directGit })
  return { fn, execFile, fetchFn: fetch }
}

describe('createPullRequest 成功路径', () => {
  it('push 用位置参数 URL（不建 remote）+ 凭据只走 env GH_TOKEN；POST /pulls 返回 prUrl/prNumber', async () => {
    const { fn, execFile, fetchFn } = build()
    const out = await fn(BASE_INPUT)
    expect(out).toEqual({ prUrl: 'https://github.com/HKUDS/DeepTutor/pull/42', prNumber: 42 })

    // ── push 断言：argv 里无 token、URL 不含凭据、有 credential.helper 重置与内联 helper ──
    expect(execFile).toHaveBeenCalledTimes(1)
    const [file, args, options] = execFile.mock.calls[0]
    expect(file).toBe('git')
    expect(args[0]).toBe('-C')
    expect(args[1]).toBe(WORKTREE)
    expect(args.join(' ')).not.toContain(TOKEN)
    expect(args).toContain('-c')
    expect(args).toContain('credential.helper=')
    const helper = args.find((arg) => arg.startsWith('!f('))
    expect(helper).toContain('GH_TOKEN')
    expect(helper).not.toContain(TOKEN)
    const pushUrl = args.find((arg) => arg.startsWith('https://github.com/'))
    expect(pushUrl).toBe('https://github.com/wmym/DeepTutor.git')
    expect(pushUrl).not.toContain('@')
    expect(args).toContain('refs/heads/fleet-agent/agent-T-31:refs/heads/fleet-agent/agent-T-31')
    expect(options.env.GH_TOKEN).toBe(TOKEN)
    expect(options.env.GIT_TERMINAL_PROMPT).toBe('0')
    expect(options.cwd).toBe(WORKTREE)
    // 未触碰 remote（没有 remote add/set-url 子命令）
    expect(args.join(' ')).not.toMatch(/remote (add|set-url)/)

    // ── POST 断言：URL、head 记法、body JSON 均无 token 明文 ──
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const [url, init] = fetchFn.mock.calls[0]
    expect(url).toBe('https://api.github.test/repos/HKUDS/DeepTutor/pulls')
    expect(init.method).toBe('POST')
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`)
    const body = JSON.parse(init.body)
    expect(body).toEqual({
      title: '修复派发竞态',
      body: 'Fixes #12\n\n改动说明',
      head: 'wmym:fleet-agent/agent-T-31',
      base: 'dev'
    })
    expect(init.body).not.toContain(TOKEN)
  })

  it('html_url 缺失时回退拼接 apiBase/<repo>/pull/<n>', async () => {
    const { fn } = build({ fetch: fakeFetch({ payload: { number: 7 } }) })
    const out = await fn(BASE_INPUT)
    expect(out).toEqual({ prUrl: 'https://api.github.test/HKUDS/DeepTutor/pull/7', prNumber: 7 })
  })

  it('push 不跳钩子：argv 里没有 --no-verify / --no-gpg-sign（pre-push 是目标仓库自己的门槛）', async () => {
    const { fn, execFile } = build()
    await fn(BASE_INPUT)
    const args = execFile.mock.calls[0][1]
    expect(args).not.toContain('--no-verify')
    expect(args.join(' ')).not.toMatch(/no-verify|no-gpg-sign/)
  })

  it('fork 仓库名与上游不同：pushUrl 用 forkRepo 全名，head 记法仍用 fork owner', async () => {
    const { fn, execFile, fetchFn } = build()
    await fn({ ...BASE_INPUT, forkRepo: 'wmym/DeepTutor-fork' })
    const pushUrl = execFile.mock.calls[0][1].find((arg) => arg.startsWith('https://github.com/'))
    expect(pushUrl).toBe('https://github.com/wmym/DeepTutor-fork.git')
    const body = JSON.parse(fetchFn.mock.calls[0][1].body)
    expect(body.head).toBe('wmym:fleet-agent/agent-T-31')
  })
})

describe('createPullRequest 失败路径', () => {
  it('HTTP 422（校验失败）：抛带 status/head/base 上下文的 Error，消息不含 token', async () => {
    const { fn } = build({
      fetch: fakeFetch({ status: 422, payload: { message: 'Validation Failed' } })
    })
    const err = await fn(BASE_INPUT).catch((e) => e)
    expect(err.message).toMatch(
      /HTTP 422.*head=wmym:fleet-agent\/agent-T-31，base=dev.*Validation Failed/
    )
    expect(err.message).not.toContain(TOKEN)
  })

  it('HTTP 500：抛带上下文的 Error；响应体不是 JSON 时兜底为原文片段', async () => {
    const { fn, fetchFn } = build()
    fetchFn.mockImplementationOnce(async () => ({
      ok: false,
      status: 502,
      text: async () => '<html>bad gateway</html>'
    }))
    await expect(fn(BASE_INPUT)).rejects.toThrow(/HTTP 502.*bad gateway/)
  })

  it('fetch 网络失败：抛带 URL 上下文的 Error，消息不含 token', async () => {
    const { fn, fetchFn } = build()
    fetchFn.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:443'))
    const err = await fn(BASE_INPUT).catch((e) => e)
    expect(err.message).toMatch(
      /POST https:\/\/api\.github\.test\/repos\/HKUDS\/DeepTutor\/pulls 网络失败.*ECONNREFUSED/
    )
    expect(err.message).not.toContain(TOKEN)
  })

  it('git push 非零退出：抛带 fork/branch 上下文的 Error；stderr 里即使混入 token 也被脱敏', async () => {
    const { fn, execFile } = build()
    execFile.mockRejectedValueOnce(
      new Error(
        `Command failed: git push remote: Invalid username or password ${TOKEN}\n    at ChildProcess`
      )
    )
    const err = await fn(BASE_INPUT).catch((e) => e)
    expect(err.message).toContain(
      'git push 到 fork wmym/DeepTutor 失败（branch=fleet-agent/agent-T-31）'
    )
    expect(err.message).toContain('[redacted]')
    expect(err.message).not.toContain(TOKEN)
  })

  it('缺 token / 缺 worktreePath / 非法 upstreamRepo / 非法分支名 / 缺 body / 超 70 字标题都抛清晰错误', async () => {
    const { fn, execFile, fetchFn } = build()
    await expect(fn({ ...BASE_INPUT, token: '' })).rejects.toThrow(/token 缺失/)
    await expect(fn({ ...BASE_INPUT, token: '   ' })).rejects.toThrow(/token 缺失/)
    await expect(fn({ ...BASE_INPUT, worktreePath: '' })).rejects.toThrow(/worktreePath 缺失/)
    await expect(fn({ ...BASE_INPUT, upstreamRepo: 'HKUDS/deep tutor!' })).rejects.toThrow(
      /upstreamRepo/
    )
    await expect(fn({ ...BASE_INPUT, upstreamRepo: 'justowner' })).rejects.toThrow(/upstreamRepo/)
    await expect(fn({ ...BASE_INPUT, forkRepo: 'wmym' })).rejects.toThrow(/forkRepo/)
    await expect(fn({ ...BASE_INPUT, forkRepo: 'wmym/deep tutor!' })).rejects.toThrow(/forkRepo/)
    // D45 起 upstream/fork 来自运行期 KV（人工可改）：'-…' / '..' 这类 git 会另作他用的形状，
    // 在真正拼 push argv 之前这道闸也要拦住，不能只指望写入口的闭集校验。
    await expect(fn({ ...BASE_INPUT, upstreamRepo: '-oProxyCommand/x' })).rejects.toThrow(
      /upstreamRepo/
    )
    await expect(fn({ ...BASE_INPUT, forkRepo: '../x' })).rejects.toThrow(/forkRepo/)
    await expect(fn({ ...BASE_INPUT, headBranch: '-oProxyCommand=evil' })).rejects.toThrow(
      /headBranch/
    )
    await expect(fn({ ...BASE_INPUT, headBranch: 'a..b' })).rejects.toThrow(/headBranch/)
    await expect(fn({ ...BASE_INPUT, baseBranch: '' })).rejects.toThrow(/baseBranch/)
    await expect(fn({ ...BASE_INPUT, body: 123 })).rejects.toThrow(/body/)
    await expect(fn({ ...BASE_INPUT, title: 'x'.repeat(MAX_PR_TITLE_LENGTH + 1) })).rejects.toThrow(
      /title/
    )
    await expect(fn({ ...BASE_INPUT, title: '' })).rejects.toThrow(/title/)
    // 校验失败根本不该触网 / 触 git
    expect(execFile).not.toHaveBeenCalled()
    expect(fetchFn).not.toHaveBeenCalled()
  })
})

describe('allowLocalDirectGit 闸门（PRD §4 隔离）', () => {
  afterEach(() => bindDirectGitPolicy(null))

  it('关掉 → 抛点名设置与 orca 终端的拒绝；git push 与 POST /pulls 都不发生（不留半截 PR）', async () => {
    const { fn, execFile, fetchFn } = build({
      directGit: createDirectGitPolicy({ readSetting: () => false })
    })
    const err = await fn(BASE_INPUT).catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toContain('createPullRequest:')
    expect(err.message).toContain(DIRECT_GIT_SETTING_KEY)
    expect(err.message).toContain('PRD §4')
    expect(err.message).toContain('git push')
    expect(execFile).not.toHaveBeenCalled()
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('关掉时先于参数校验：缺 token 也说同一句拒绝，不误导向「去配 token」', async () => {
    const { fn, execFile, fetchFn } = build({
      directGit: createDirectGitPolicy({ readSetting: () => false })
    })
    const err = await fn({ ...BASE_INPUT, token: '' }).catch((e) => e)
    expect(err.message).toContain(DIRECT_GIT_SETTING_KEY)
    expect(err.message).not.toContain('token 缺失')
    expect(execFile).not.toHaveBeenCalled()
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('开着 → 行为不变（默认未接线按开）', async () => {
    const { fn, execFile, fetchFn } = build()
    expect(await fn(BASE_INPUT)).toEqual({
      prUrl: 'https://github.com/HKUDS/DeepTutor/pull/42',
      prNumber: 42
    })
    expect(execFile).toHaveBeenCalledTimes(1)
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it('设置读失败 → 按开：push 照常（旧宿主没有 settings 面时 PR 通道不能消失）', async () => {
    const { fn, execFile } = build({
      directGit: createDirectGitPolicy({
        readSetting: () => {
          throw new Error('unknown_method settings.get')
        }
      })
    })
    await expect(fn(BASE_INPUT)).resolves.toMatchObject({ prNumber: 42 })
    expect(execFile).toHaveBeenCalledTimes(1)
  })

  it('未注入 directGit 时走模块级绑定：bind 一次即拒绝，调用点（task-actions）不必改签名', async () => {
    const { fn, execFile } = build()
    bindDirectGitPolicy(() => false)
    await expect(fn(BASE_INPUT)).rejects.toThrow(DIRECT_GIT_SETTING_KEY)
    expect(execFile).not.toHaveBeenCalled()
    bindDirectGitPolicy(null)
    await expect(fn(BASE_INPUT)).resolves.toMatchObject({ prNumber: 42 })
  })

  it('directGit 缺 isEnabled/refusal：构造期 TypeError', () => {
    expect(() =>
      createPullRequest({ fetch: fakeFetch(), execFile: fakeExecFile(), directGit: {} })
    ).toThrow(TypeError)
  })
})

describe('PR 元数据构造', () => {
  it('parseIssueRef：取标题首个 #数字；没有返回 null', () => {
    expect(parseIssueRef('修复派发竞态 #123 的重试')).toBe('123')
    expect(parseIssueRef('Fixes #45 补测试')).toBe('45')
    expect(parseIssueRef('没有 issue 引用')).toBe(null)
    expect(parseIssueRef('#999 开头也算')).toBe('999')
    expect(parseIssueRef(undefined)).toBe(null)
  })

  it('clampPrTitle：≤70 原样；超长截到 70（67+省略号）', () => {
    expect(clampPrTitle('  短标题  ')).toBe('短标题')
    const long = '很长的标题'.repeat(30)
    const clamped = clampPrTitle(long)
    expect(clamped.length).toBe(MAX_PR_TITLE_LENGTH)
    expect(clamped.endsWith('…')).toBe(true)
    expect(clampPrTitle('', 70)).toBe('')
  })

  it('buildPrBody：含 Fixes #<n>（解析不到则省略）、改动说明、测试说明、清单', () => {
    const withIssue = buildPrBody({
      taskTitle: '修复派发竞态 #123',
      prompt: '把竞态修掉并补回归测试',
      issueNumber: parseIssueRef('修复派发竞态 #123'),
      headBranch: 'fleet-agent/agent-T-31',
      baseBranch: 'dev'
    })
    expect(withIssue).toContain('Fixes #123')
    expect(withIssue).toContain('## 改动说明')
    expect(withIssue).toContain('把竞态修掉并补回归测试')
    expect(withIssue).toContain('fleet-agent/agent-T-31')
    expect(withIssue).toContain('## 测试说明')
    expect(withIssue).toContain('- [ ] CI 通过')

    const noIssue = buildPrBody({
      taskTitle: '没有 issue',
      prompt: 'p',
      issueNumber: null,
      headBranch: 'b',
      baseBranch: 'dev'
    })
    expect(noIssue).not.toContain('Fixes #')
    expect(noIssue).toContain('## 清单')
  })
})
