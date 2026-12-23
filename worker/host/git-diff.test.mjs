// worker/host/git-diff.mjs 单测（F-401/F-402 + D39 脏改动）：execFile 全 mock，不真跑 git。
// 覆盖：单页/多页切分（UTF-8 字节预算、超长单行行内切块 PRD §2.3）、页码夹回与非法页码、
// base/worktree 校验（缺 base 明确报错、不做 HEAD~1 证据采集）、git 失败 → { error } 不抛、
// 分页数防御上限、空 diff、allowLocalDirectGit 闸门（关掉拒绝、开/读失败行为不变）、
// D39：脏改动计数（parsePorcelainStatus 三类计数、--no-optional-locks、读到 0 与读不到的三态）。

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  DEFAULT_DIRTY_PROBE_TIMEOUT_MS,
  DEFAULT_GIT_DIFF_MAX_BUFFER,
  DEFAULT_GIT_DIFF_PAGE_BYTES,
  DEFAULT_GIT_DIFF_TIMEOUT_MS,
  DIRTY_FILE_COUNT_MAX,
  UNTRACKED_ALL_FLAG,
  createGitDiff,
  createWorktreeDirtyProbe,
  parsePorcelainStatus
} from './git-diff.mjs'
import {
  DIRECT_GIT_SETTING_KEY,
  bindDirectGitPolicy,
  createDirectGitPolicy
} from './direct-git-policy.mjs'

const WT = 'D:/wt/agent-T-1'
/** D39：工作树读到了、且确实干净时必然带上的一对字段（缺字段 = 读不到，不是 0）。 */
const CLEAN = { dirtyFiles: 0, uncommitted: false }

/** TaskRow 形状的最小任务（worktreePath/base/branch 由调度器落库）。 */
function task(over = {}) {
  return { id: 'T-1', worktreePath: WT, base: 'main', branch: 'fleet-agent/agent-T-1', ...over }
}

/**
 * mock execFile：记录调用参数，可让调用失败。
 * D39 起 getDiff 会读两次 git（diff + status），按参数分流：`dirty` 是 status 的输出，
 * 默认空串 = 干净工作树（不是「读不到」——两者在返回值里必须是两件事）。
 */
function mockExecFile({ stdout = '', stderr = '', dirty = '', reject = null } = {}) {
  const execFile = vi.fn(async (_file, args) => {
    if (reject) throw reject
    return { stdout: args.includes('status') ? dirty : stdout, stderr }
  })
  return execFile
}

describe('getDiff 正常路径', () => {
  it('单页：execFile 收到 git diff <base>...HEAD（参数数组 + cwd + timeout/maxBuffer/windowsHide），patch 不带结尾换行', async () => {
    const execFile = mockExecFile({ stdout: 'diff --git a/x b/x\n@@ -1 +1 @@\n-a\n+b\n' })
    const diff = createGitDiff({ execFile })
    const out = await diff.getDiff(task())
    expect(out).toEqual({
      pages: 1,
      page: 1,
      lines: 4,
      patch: 'diff --git a/x b/x\n@@ -1 +1 @@\n-a\n+b',
      ...CLEAN
    })
    // D39：diff 之外多一次 status（脏改动计数），所以是 2 次 spawn，且第 1 次仍是 diff。
    expect(execFile).toHaveBeenCalledTimes(2)
    const [file, args, options] = execFile.mock.calls[0]
    expect(file).toBe('git')
    expect(args).toEqual(['diff', 'main...HEAD'])
    expect(options).toEqual({
      cwd: WT,
      timeout: DEFAULT_GIT_DIFF_TIMEOUT_MS,
      maxBuffer: DEFAULT_GIT_DIFF_MAX_BUFFER,
      windowsHide: true
    })
  })

  it('多页：pageSize 字节预算按行切分；指定页返回对应切片，页码/行数/总页数正确', async () => {
    // 每行 4 字符 + 1 换行 = 5B；pageSize=10 → 第 1 页 2 行（10B 恰好不超），第 2 页 1 行。
    const execFile = mockExecFile({ stdout: 'aaaa\nbbbb\ncccc\n' })
    const diff = createGitDiff({ execFile })
    expect(await diff.getDiff(task(), { page: 1, pageSize: 10 })).toEqual({
      pages: 2,
      page: 1,
      lines: 3,
      patch: 'aaaa\nbbbb',
      ...CLEAN
    })
    expect(await diff.getDiff(task(), { page: 2, pageSize: 10 })).toEqual({
      pages: 2,
      page: 2,
      lines: 3,
      patch: 'cccc',
      ...CLEAN
    })
    expect(execFile).toHaveBeenCalledTimes(4)
  })

  it('页码越界夹回 [1, pages]；小数页码向下取整；省略 page 默认第 1 页', async () => {
    const execFile = mockExecFile({ stdout: 'l1\nl2\nl3\n' })
    const diff = createGitDiff({ execFile, timeoutMs: 1000 })
    expect((await diff.getDiff(task(), { page: 99, pageSize: 5 })).page).toBe(3)
    expect((await diff.getDiff(task(), { pageSize: 5 })).page).toBe(1)
    expect((await diff.getDiff(task(), { page: 1.9, pageSize: 5 })).page).toBe(1)
  })

  it('按 UTF-8 字节数预算：CJK 行按 3B/字计，不是按字符数', async () => {
    // '中文' = 6B + 1 换行 = 7B；pageSize=8 → 第 1 页只装得下它，'ab'（3B）进下一页。
    const execFile = mockExecFile({ stdout: '中文\nab\n' })
    const diff = createGitDiff({ execFile })
    const out = await diff.getDiff(task(), { pageSize: 8 })
    expect(out.pages).toBe(2)
    expect(out.patch).toBe('中文')
    expect((await diff.getDiff(task(), { page: 2, pageSize: 8 })).patch).toBe('ab')
  })

  it('单行超过页预算：按 pageSize 内切块后顺序入页，不丢内容（PRD §2.3）', async () => {
    // pageSize=4 → 块预算 = pageSize-1 = 3B（留 1B 给换行）：'abcdefgh' 切成 abc/def/gh，
    // 每页仍是「一块 + 换行 ≤ 4B」，旧的「一行多大页就多大」在这里必须是 4 页而不是 2 页。
    const execFile = mockExecFile({ stdout: 'abcdefgh\nx\n' })
    const diff = createGitDiff({ execFile })
    const out = await diff.getDiff(task(), { pageSize: 4 })
    expect(out.pages).toBe(4)
    expect(out.lines).toBe(2) // 行数仍是 diff 的真实行数，切块只是分页手段
    expect(out.patch).toBe('abc')
    expect((await diff.getDiff(task(), { page: 2, pageSize: 4 })).patch).toBe('def')
    expect((await diff.getDiff(task(), { page: 3, pageSize: 4 })).patch).toBe('gh')
    expect((await diff.getDiff(task(), { page: 4, pageSize: 4 })).patch).toBe('x')
    // 内容一个不丢、顺序不乱：把所有页拼起来去掉行分隔后逐字等于原输出去掉行分隔
    //（块边界在页里以换行呈现，这是「页内可分块」必然的代价，行数仍按 diff 真实行数报）。
    const flat = (text) => text.replace(/\n/g, '')
    const joined = await Promise.all(
      [1, 2, 3, 4].map((page) => diff.getDiff(task(), { page, pageSize: 4 }))
    )
    expect(flat(joined.map((entry) => entry.patch).join('\n'))).toBe(flat('abcdefgh\nx'))
  })

  it('空 diff（无差异）：pages=1、lines=0、patch 空串', async () => {
    const diff = createGitDiff({ execFile: mockExecFile({ stdout: '' }) })
    expect(await diff.getDiff(task())).toEqual({
      pages: 1,
      page: 1,
      lines: 0,
      patch: '',
      ...CLEAN
    })
  })
})

describe('getDiff 入参校验（不触碰 git）', () => {
  it('缺 worktreePath：明确报错，execFile 不被调用', async () => {
    const execFile = mockExecFile()
    const diff = createGitDiff({ execFile })
    const out = await diff.getDiff({ id: 'T-1', base: 'main' })
    expect(out.error).toMatch(/缺少 worktreePath/)
    expect(execFile).not.toHaveBeenCalled()
  })

  it('base 缺失/非法：明确报错、绝不退化成 HEAD~1 证据采集，execFile 不被调用', async () => {
    const execFile = mockExecFile()
    const diff = createGitDiff({ execFile })
    for (const base of [null, undefined, '', '  ', '-evil', 'a b']) {
      const out = await diff.getDiff(task({ base }))
      expect(out.error).toMatch(/base/)
      expect(out.patch).toBeUndefined()
    }
    expect(execFile).not.toHaveBeenCalled()
  })

  it('page 非法（0/小数取整后 <1/负数/NaN/字符串）：报错，execFile 不被调用', async () => {
    const execFile = mockExecFile()
    const diff = createGitDiff({ execFile })
    for (const page of [0, 0.2, -1, Number.NaN, '2']) {
      const out = await diff.getDiff(task(), { page })
      expect(out.error).toMatch(/page 必须是 ≥1 的数字/)
    }
    expect(execFile).not.toHaveBeenCalled()
  })

  it('pageSize 非法：报错，execFile 不被调用', async () => {
    const diff = createGitDiff({ execFile: mockExecFile() })
    expect((await diff.getDiff(task(), { pageSize: 0 })).error).toMatch(/pageSize/)
    expect((await diff.getDiff(task(), { pageSize: 'big' })).error).toMatch(/pageSize/)
  })
})

describe('getDiff 失败路径（绝不抛错）', () => {
  it('git 非零退出：{ error } 含消息与 stderr 摘要，不含 patch 内容', async () => {
    const execFile = mockExecFile({
      reject: Object.assign(new Error('git diff 退出码 128: fatal: bad revision'), {
        stderr: "fatal: ambiguous argument 'main...HEAD'"
      })
    })
    const diff = createGitDiff({ execFile })
    const out = await diff.getDiff(task())
    expect(out.error).toContain('git diff main...HEAD 失败')
    expect(out.error).toContain('退出码 128')
    expect(out.error).toContain('ambiguous argument')
    expect(out.patch).toBeUndefined()
  })

  it('execFile 抛普通 Error（如超时/ENOBUFS）也归一为 { error }', async () => {
    const execFile = mockExecFile({ reject: new Error('git diff 超时（10000ms）') })
    const diff = createGitDiff({ execFile })
    expect((await diff.getDiff(task())).error).toContain('超时')
  })

  it('result 形状异常（stdout 非字符串）按空 diff 处理，不抛', async () => {
    const execFile = vi.fn(async () => undefined)
    const diff = createGitDiff({ execFile })
    expect(await diff.getDiff(task())).toEqual({ pages: 1, page: 1, lines: 0, patch: '' })
  })
})

describe('防御上限', () => {
  it('超过 maxPages：返回 error 引导去终端看完整 diff，不返回部分页', async () => {
    // 10 行 × 每行 5B，pageSize=4 → 每页 1 行 = 10 页 > maxPages 3。
    const execFile = mockExecFile({
      stdout: Array.from({ length: 10 }, (_, i) => `l${i}`).join('\n') + '\n'
    })
    const diff = createGitDiff({ execFile, maxPages: 3 })
    const out = await diff.getDiff(task(), { pageSize: 5 })
    expect(out.error).toMatch(/diff 过大（10 行 → 10 页，超过 3 页上限）/)
    expect(out.patch).toBeUndefined()
  })

  it('恰好等于 maxPages：正常返回', async () => {
    const execFile = mockExecFile({ stdout: 'l0\nl1\nl2\n' })
    const diff = createGitDiff({ execFile, maxPages: 3 })
    const out = await diff.getDiff(task(), { pageSize: 4 })
    expect(out.pages).toBe(3)
    expect(out.page).toBe(1)
  })
})

describe('createGitDiff 构造校验', () => {
  it('execFile 非函数 / timeoutMs 非正数：同步 TypeError', () => {
    expect(() => createGitDiff({ execFile: 'nope' })).toThrow(TypeError)
    expect(() => createGitDiff({ execFile: vi.fn(), timeoutMs: 0 })).toThrow(TypeError)
    expect(() => createGitDiff({ execFile: vi.fn(), maxPages: -1 })).toThrow(TypeError)
    expect(() => createGitDiff({ execFile: vi.fn(), maxBuffer: 0 })).toThrow(TypeError)
  })

  it('directGit 缺 isEnabled/refusal：同步 TypeError', () => {
    expect(() => createGitDiff({ execFile: vi.fn(), directGit: {} })).toThrow(TypeError)
    expect(() => createGitDiff({ execFile: vi.fn(), directGit: null })).toThrow(TypeError)
  })

  it('D39：dirtyProbe 非函数非 null → 同步 TypeError', () => {
    expect(() => createGitDiff({ execFile: vi.fn(), dirtyProbe: 'nope' })).toThrow(TypeError)
    expect(() => createGitDiff({ execFile: vi.fn(), dirtyProbe: null })).not.toThrow(TypeError)
  })
})

describe('parsePorcelainStatus（D39 脏改动计数）', () => {
  it('未跟踪 / 已 add 未 commit / 改了没 add 三类各归各位', () => {
    expect(parsePorcelainStatus('?? new.ts\nM  staged.ts\n M worktree.ts\n')).toEqual({
      total: 3,
      staged: 1,
      unstaged: 1,
      untracked: 1
    })
  })

  it('既暂存又继续改（MM）在两栏各计一次：三栏之和大于 total 是 porcelain 的形状，不是数错', () => {
    expect(parsePorcelainStatus('MM both.ts\n')).toEqual({
      total: 1,
      staged: 1,
      unstaged: 1,
      untracked: 0
    })
  })

  it('未合并冲突与重命名都算条目（一行一项）', () => {
    expect(parsePorcelainStatus('UU conflicted.ts\nR  old.ts -> new.ts\n')).toEqual({
      total: 2,
      staged: 2,
      unstaged: 1,
      untracked: 0
    })
  })

  it('空输出 = 干净（total 0），不是读不到；注释行与空白行不算条目', () => {
    expect(parsePorcelainStatus('')).toEqual({ total: 0, staged: 0, unstaged: 0, untracked: 0 })
    expect(parsePorcelainStatus('\n\n')).toEqual({ total: 0, staged: 0, unstaged: 0, untracked: 0 })
    expect(parsePorcelainStatus('# branch.oid abc\n# branch.head main\nM  x.ts\n')).toEqual({
      total: 1,
      staged: 1,
      unstaged: 0,
      untracked: 0
    })
  })

  it('非字符串（stdout 缺失/是对象）→ null：干净与读不到必须是两个值', () => {
    expect(parsePorcelainStatus(undefined)).toBeNull()
    expect(parsePorcelainStatus(null)).toBeNull()
    expect(parsePorcelainStatus({})).toBeNull()
  })
})

describe('createWorktreeDirtyProbe（D39 脏改动读取）', () => {
  const allowOnly = { isEnabled: async () => true }

  it('spawn 的是 git --no-optional-locks status --porcelain --untracked-files=all，cwd 用 worktree 绝对路径', async () => {
    const calls = []
    const execFile = vi.fn(async (file, args, options) => {
      calls.push({ file, args, options })
      return { stdout: 'M  a.ts\n?? b.ts\n' }
    })
    const got = await createWorktreeDirtyProbe({ execFile, directGit: allowOnly })({
      worktreePath: 'C:/repo/wt-1'
    })
    expect(got).toEqual({ total: 2, staged: 1, unstaged: 0, untracked: 1 })
    expect(calls).toHaveLength(1)
    expect(calls[0].file).toBe('git')
    // 少了 --no-optional-locks，git status 会顺手写 index：观测动作不该改被观测对象。
    // 少了 --untracked-files=all（D48），整棵未跟踪目录只折成一行，脏规模少报一个数量级。
    expect(calls[0].args).toEqual([
      '--no-optional-locks',
      'status',
      '--porcelain',
      UNTRACKED_ALL_FLAG
    ])
    expect(UNTRACKED_ALL_FLAG).toBe('--untracked-files=all')
    expect(calls[0].options.cwd).toBe('C:/repo/wt-1')
    expect(calls[0].options.timeout).toBe(DEFAULT_DIRTY_PROBE_TIMEOUT_MS)
    expect(calls[0].options.windowsHide).toBe(true)
  })

  it('闸门关闭 → null 且一次 git 都不 spawn（与 createGitDiff/createCommitSubjects 同口径）', async () => {
    const execFile = vi.fn(async () => ({ stdout: 'M  a.ts\n' }))
    const got = await createWorktreeDirtyProbe({
      execFile,
      directGit: { isEnabled: async () => false }
    })({ worktreePath: 'C:/repo/wt-1' })
    expect(got).toBeNull()
    expect(execFile).not.toHaveBeenCalled()
  })

  it('缺 worktreePath / 只有空白 → null 且不 spawn；git 抛错也吞成 null', async () => {
    const failing = vi.fn(async () => {
      throw new Error('fatal: not a git repository')
    })
    const probe = createWorktreeDirtyProbe({ execFile: failing, directGit: allowOnly })
    expect(await probe({})).toBeNull()
    expect(await probe({ worktreePath: '   ' })).toBeNull()
    expect(await probe()).toBeNull()
    expect(failing).not.toHaveBeenCalled()
    expect(await probe({ worktreePath: 'C:/repo/gone' })).toBeNull()
    expect(failing).toHaveBeenCalledTimes(1)
  })

  it('构造期校验：execFile 非函数、directGit 缺 isEnabled 直接 TypeError', () => {
    expect(() => createWorktreeDirtyProbe({ execFile: 'nope' })).toThrow(TypeError)
    expect(() => createWorktreeDirtyProbe({ execFile: vi.fn(), directGit: {} })).toThrow(TypeError)
  })
})

describe('D48：脏计数的截断护栏（parsePorcelainStatus + 探针 + getDiff）', () => {
  const allowOnly = { isEnabled: async () => true }
  /** 造 n 行未跟踪条目（模拟 -uall 摊开后的形状：一行一个文件，不是折成目录）。 */
  const untrackedLines = (n) => Array.from({ length: n }, (_, i) => `?? build/f${i}.js`).join('\n')

  it('未跟踪摊开后按文件计：一个目录里 14 个文件就是 14，不是折行的 1', () => {
    expect(parsePorcelainStatus(untrackedLines(14))).toMatchObject({ total: 14, untracked: 14 })
    // 旧的折叠形状（同一条目录只有一行）正是少报一个数量级的那一端——两个形状在这里必须分开。
    expect(parsePorcelainStatus('?? plugins/fleet-console/acceptance/')).toMatchObject({ total: 1 })
  })

  it('到上限即停：truncated/truncatedAt 出现、total 恰为上限，且绝不抛', () => {
    const out = parsePorcelainStatus(untrackedLines(4000))
    expect(out).toMatchObject({ total: DIRTY_FILE_COUNT_MAX, truncated: true, truncatedAt: 500 })
    expect(out.untracked).toBe(DIRTY_FILE_COUNT_MAX)
    expect(Number.isFinite(out.total)).toBe(true)
  })

  it('没到上限时这两个键整对缺席（截断与「数完了」必须能分开，也保住既有 toEqual 断言）', () => {
    const out = parsePorcelainStatus(untrackedLines(3))
    expect('truncated' in out).toBe(false)
    expect('truncatedAt' in out).toBe(false)
  })

  it('上限恰好数满不算截断；多一行才算', () => {
    expect(parsePorcelainStatus(untrackedLines(DIRTY_FILE_COUNT_MAX)).truncated).toBeUndefined()
    expect(parsePorcelainStatus(untrackedLines(DIRTY_FILE_COUNT_MAX + 1)).truncated).toBe(true)
  })

  it('注释行与空行不吃预算（displayCommentPrefix 的头部不该挤掉真实条目）', () => {
    const noise = '# branch.oid abc\n# branch.head main\n\n'
    const out = parsePorcelainStatus(noise + untrackedLines(DIRTY_FILE_COUNT_MAX))
    expect(out).toMatchObject({ total: DIRTY_FILE_COUNT_MAX })
    expect('truncated' in out).toBe(false)
  })

  it('量级自证：上限是现场清单上限的 25 倍、且远小于产物爆炸规模', () => {
    expect(DIRTY_FILE_COUNT_MAX).toBe(500)
    expect(DIRTY_FILE_COUNT_MAX).toBeGreaterThan(14) // 真机 T-108 实际规模
    expect(DIRTY_FILE_COUNT_MAX).toBeLessThan(4000) // brief 点名的构建产物量级
  })

  it('探针把上限转给解析（注入小上限即可测截断，不必造 500 个文件）', async () => {
    const execFile = vi.fn(async () => ({ stdout: untrackedLines(9) }))
    const got = await createWorktreeDirtyProbe({
      execFile,
      directGit: allowOnly,
      maxDirtyCount: 4
    })({ worktreePath: 'C:/repo/wt-1' })
    expect(got).toMatchObject({ total: 4, untracked: 4, truncated: true, truncatedAt: 4 })
  })

  it('探针的 maxDirtyCount 非正数 → 构造期 TypeError（不静默退回默认）', () => {
    for (const bad of [0, -1, Number.NaN, 'lots']) {
      expect(() =>
        createWorktreeDirtyProbe({ execFile: vi.fn(), directGit: allowOnly, maxDirtyCount: bad })
      ).toThrow(TypeError)
    }
  })

  it('getDiff：截断时额外回报 dirtyTruncated，dirtyFiles 读作下界而不是实数', async () => {
    const execFile = mockExecFile({ stdout: 'a\n', dirty: untrackedLines(4000) })
    const out = await createGitDiff({ execFile }).getDiff(task())
    expect(out.dirtyFiles).toBe(DIRTY_FILE_COUNT_MAX)
    expect(out.dirtyTruncated).toBe(true)
    expect(out.uncommitted).toBe(true)
  })

  it('getDiff：未截断时不带 dirtyTruncated（既有返回形状逐字节不变）', async () => {
    const out = await createGitDiff({
      execFile: mockExecFile({ stdout: 'a\n', dirty: untrackedLines(14) })
    }).getDiff(task())
    expect(out.dirtyFiles).toBe(14)
    expect('dirtyTruncated' in out).toBe(false)
    expect(out).toEqual({
      pages: 1,
      page: 1,
      lines: 1,
      patch: 'a',
      dirtyFiles: 14,
      uncommitted: true
    })
  })
})

describe('getDiff 的脏改动可见性（D39）', () => {
  it('工作树脏：dirtyFiles/uncommitted 如实带出，patch 仍只含 base...HEAD 的提交内容', async () => {
    const execFile = mockExecFile({
      stdout: 'diff --git a/x b/x\n-a\n+b\n',
      dirty: 'M  y.ts\n?? z.ts\n'
    })
    const out = await createGitDiff({ execFile }).getDiff(task())
    expect(out.dirtyFiles).toBe(2)
    expect(out.uncommitted).toBe(true)
    expect(out.patch).toBe('diff --git a/x b/x\n-a\n+b')
    // status 的输出一个字都不能混进 patch：混进去就是拿未提交的半成品冒充分支事实。
    expect(out.patch).not.toContain('y.ts')
    expect(out.pages).toBe(1)
  })

  it('脏改动读取失败（工作树已不存在）→ 两个字段整对缺席，patch 照常返回，不抛', async () => {
    const execFile = vi.fn(async (_file, args) => {
      if (args.includes('status')) throw new Error('fatal: cannot change to missing dir')
      return { stdout: 'a\n', stderr: '' }
    })
    const out = await createGitDiff({ execFile }).getDiff(task())
    expect(out.patch).toBe('a')
    expect('dirtyFiles' in out).toBe(false)
    expect('uncommitted' in out).toBe(false)
  })

  it('diff 本身失败 → { error }，不会为脏改动多 spawn 一次 git', async () => {
    const execFile = mockExecFile({ reject: new Error('git diff 退出码 128') })
    const out = await createGitDiff({ execFile }).getDiff(task())
    expect(out.error).toContain('失败')
    expect(execFile).toHaveBeenCalledTimes(1)
  })

  it('注入 dirtyProbe 即接管计数（生产不注入，走默认探针）', async () => {
    const execFile = mockExecFile({ stdout: 'a\n' })
    const out = await createGitDiff({
      execFile,
      dirtyProbe: async () => ({ total: 7, staged: 1, unstaged: 1, untracked: 5 })
    }).getDiff(task())
    expect(out.dirtyFiles).toBe(7)
    expect(out.uncommitted).toBe(true)
    expect(execFile).toHaveBeenCalledTimes(1)
  })
})

describe('allowLocalDirectGit 闸门（PRD §4 隔离）', () => {
  afterEach(() => bindDirectGitPolicy(null))

  it('关掉 → { error } 点名设置与 orca 终端，execFile 一次都不调', async () => {
    const execFile = mockExecFile({ stdout: 'x\n' })
    const diff = createGitDiff({
      execFile,
      directGit: createDirectGitPolicy({ readSetting: () => false })
    })
    const out = await diff.getDiff(task())
    expect(out.error).toContain(DIRECT_GIT_SETTING_KEY)
    expect(out.error).toContain('PRD §4')
    expect(out.error).toContain('orca 终端')
    expect(out.patch).toBeUndefined()
    expect(execFile).not.toHaveBeenCalled()
  })

  it('关掉时先于参数校验：缺 base/缺 worktree 也说同一句拒绝，不误报「任务缺 base」', async () => {
    const execFile = mockExecFile()
    const diff = createGitDiff({
      execFile,
      directGit: createDirectGitPolicy({ readSetting: () => false })
    })
    const off = await diff.getDiff(task({ base: null, worktreePath: '' }))
    const on = await createGitDiff({ execFile }).getDiff(task({ base: null }))
    expect(off.error).toContain(DIRECT_GIT_SETTING_KEY)
    expect(on.error).not.toContain(DIRECT_GIT_SETTING_KEY)
    expect(on.error).toContain('base')
    expect(execFile).not.toHaveBeenCalled()
  })

  it('开着 → 行为逐字节不变（默认未接线也算开着：fail-open）', async () => {
    const execFile = mockExecFile({ stdout: 'diff --git a/x b/x\n-a\n+b\n' })
    const out = await createGitDiff({ execFile }).getDiff(task())
    expect(out).toEqual({
      pages: 1,
      page: 1,
      lines: 3,
      patch: 'diff --git a/x b/x\n-a\n+b',
      ...CLEAN
    })
    expect(execFile).toHaveBeenCalledTimes(2)
  })

  it('设置读失败 → 按开：execFile 照常调（看板不能因设置读不到而空掉）', async () => {
    const execFile = mockExecFile({ stdout: 'a\n' })
    const diff = createGitDiff({
      execFile,
      directGit: createDirectGitPolicy({
        readSetting: () => {
          throw new Error('host 没有 settings.get')
        }
      })
    })
    expect(await diff.getDiff(task())).toEqual({
      pages: 1,
      page: 1,
      lines: 1,
      patch: 'a',
      ...CLEAN
    })
    expect(execFile).toHaveBeenCalledTimes(2)
  })

  it('未注入 directGit 时走模块级绑定：activate 里 bind 一次即生效，不必改调用点', async () => {
    const execFile = mockExecFile({ stdout: 'a\n' })
    bindDirectGitPolicy(() => false)
    expect((await createGitDiff({ execFile }).getDiff(task())).error).toContain(
      DIRECT_GIT_SETTING_KEY
    )
    expect(execFile).not.toHaveBeenCalled()
    bindDirectGitPolicy(null)
    expect((await createGitDiff({ execFile }).getDiff(task())).patch).toBe('a')
  })
})
