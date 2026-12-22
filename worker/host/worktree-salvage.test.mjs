// D46 抢救器的单测：worker/host/worktree-salvage.mjs（fleet.action salvage 的 git 侧实现）。
// 这一层是这条线上**唯一会写别人工作树**的地方，所以断言的重心不是「能不能提交」，而是
// 「除了 add+commit 之外什么都不做」+「每一种失败都落在可分辨的机读码上」：
// 闸门先于任何 spawn、路径只从入参来、干净树绝不 spawn add/commit、写命令不带 --no-verify/--allow-empty、
// 全程不出现 push/merge/checkout/config/branch -D/worktree remove。
// git 用 execFile 桩（参数数组可见），真机 git 另见审计 §39 的验收配方。

import { describe, expect, it } from 'vitest'

import {
  SALVAGE_DIRTY_COUNT_MAX,
  SALVAGE_ERROR_CODES,
  SALVAGE_EVENT_KIND,
  SalvageError,
  buildSalvageCommitMessage,
  createWorktreeSalvager,
  parsePorcelainPaths
} from './worktree-salvage.mjs'
import { UNTRACKED_ALL_FLAG } from './git-diff.mjs'
import { directGitRefusal } from './direct-git-policy.mjs'

const WORKTREE = 'C:/Users/Admin/orca/workspaces/orca-fleet-console/agent-T-106'
/** 真机 T-106 收口时那棵树里的形状：3 个新文件 + 3 个改动（2 已 add 未 commit、4 改了没 add）。 */
const DIRTY_T106 = [
  ' M worker/main.mjs',
  'M  worker/github/token-shape.mjs',
  'A  worker/secrets-inject.test.mjs',
  '?? worker/secrets-probe.test.mjs',
  '?? docs/scratch/',
  'R  worker/old.mjs -> worker/host/new.mjs'
].join('\n')

/**
 * git 执行器桩：按子命令分派，记录每次调用的 file/args/cwd/timeout，未预期的子命令直接抛错
 * （宁可红一条用例，也不让新加的 git 调用悄悄通过——「顺手多调一次 push」就是靠这条抓的）。
 * @param {{ inside?: string, insideFail?: unknown, status?: string, statusFail?: unknown,
 *   addFail?: unknown, commitFail?: unknown, head?: string, headFail?: unknown }} [script]
 */
function gitStub(script = {}) {
  /** @type {Array<{ file: string, args: string[], cwd: unknown, timeout: unknown }>} */
  const calls = []
  const execFile = async (file, args, options) => {
    calls.push({ file, args, cwd: options?.cwd, timeout: options?.timeout })
    // 子命令 = 第一个非旗标参数（读侧带 --no-optional-locks 前缀，写侧没有）。
    const verb = args.find((arg) => !arg.startsWith('--'))
    if (args.includes('--is-inside-work-tree')) {
      if (script.insideFail) throw script.insideFail
      return { stdout: script.inside ?? 'true\n' }
    }
    if (verb === 'status') {
      if (script.statusFail) throw script.statusFail
      return { stdout: script.status ?? '' }
    }
    if (verb === 'add') {
      if (script.addFail) throw script.addFail
      return { stdout: '' }
    }
    if (verb === 'commit') {
      if (script.commitFail) throw script.commitFail
      return { stdout: `[fleet-agent/agent-T-106 9c67ef5f] ${args[2]}\n` }
    }
    if (verb === 'rev-parse' && args.includes('HEAD')) {
      if (script.headFail) throw script.headFail
      return { stdout: script.head ?? '9c67ef5f\n' }
    }
    throw new Error(`未预期的 git 调用：${args.join(' ')}`)
  }
  /** 每个 git 调用的子命令名（去掉 --no-optional-locks 旗标）。 */
  const verbs = () => calls.map((call) => call.args.find((arg) => !arg.startsWith('--')))
  return { execFile, calls, verbs }
}

const openGate = { isEnabled: async () => true, refusal: directGitRefusal }
const closedGate = { isEnabled: async () => false, refusal: directGitRefusal }

/** 造一个闸门开着的抢救器。@param {ReturnType<typeof gitStub>} stub */
function salvagerWith(stub, directGit = openGate) {
  return createWorktreeSalvager({ execFile: stub.execFile, directGit })
}

const salvageOf = (stub, input = {}) =>
  salvagerWith(stub).salvage({ worktreePath: WORKTREE, taskId: 'T-106', ...input })

describe('D46 salvage：闸门与入参守先在一切 spawn 之前', () => {
  it('闸门关闭 → gate_closed，且一次 git 都不 spawn（关的是一条通道，不是这一行的数据）', async () => {
    const stub = gitStub({ status: DIRTY_T106 })
    await expect(
      salvagerWith(stub, closedGate).salvage({ worktreePath: WORKTREE, taskId: 'T-106' })
    ).rejects.toMatchObject({ salvageCode: 'gate_closed' })
    expect(stub.calls).toHaveLength(0)
  })

  it('闸门关闭的文案就是 direct-git-policy 的拒绝文案（含 allowLocalDirectGit 与补救指引）', async () => {
    const stub = gitStub()
    const error = await salvagerWith(stub, closedGate)
      .salvage({ worktreePath: WORKTREE, taskId: 'T-106' })
      .catch((cause) => cause)
    expect(error).toBeInstanceOf(SalvageError)
    expect(error.message).toContain('allowLocalDirectGit')
    expect(error.message).toContain('salvage')
  })

  it('缺 worktreePath → missing_worktree，不 spawn（路径只从任务记录来，不猜不回退）', async () => {
    for (const value of [undefined, null, '', '   ']) {
      const stub = gitStub()
      await expect(salvageOf(stub, { worktreePath: value })).rejects.toMatchObject({
        salvageCode: 'missing_worktree'
      })
      expect(stub.calls).toHaveLength(0)
    }
  })

  it('taskId 不是 T-<n> 这类短令牌 → bad_task_id，不 spawn（这条串要进 commit message 的 argv 位）', async () => {
    for (const value of [
      '',
      '   ',
      '-m rm -rf /',
      '../etc/passwd',
      'T-106; git push',
      'a'.repeat(60)
    ]) {
      const stub = gitStub()
      await expect(salvageOf(stub, { taskId: value })).rejects.toMatchObject({
        salvageCode: 'bad_task_id'
      })
      expect(stub.calls).toHaveLength(0)
    }
  })

  it('inspect 与 salvage 同一套判定（闸门/路径/树守卫一个口径）', async () => {
    const stub = gitStub({ status: DIRTY_T106 })
    const out = await salvagerWith(stub).inspect({ worktreePath: WORKTREE })
    expect(out.dirty.total).toBe(6)
    expect(stub.verbs()).toEqual(['rev-parse', 'status'])
    await expect(
      salvagerWith(gitStub(), closedGate).inspect({ worktreePath: WORKTREE })
    ).rejects.toMatchObject({ salvageCode: 'gate_closed' })
  })
})

describe('D46 salvage：目标必须是这座工作树', () => {
  it('目录不存在（ENOENT）→ missing_worktree，文案说「改动不在盘上」', async () => {
    const stub = gitStub({
      insideFail: Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' })
    })
    const error = await salvageOf(stub).catch((cause) => cause)
    expect(error.salvageCode).toBe('missing_worktree')
    expect(error.message).toContain('已不存在')
    expect(stub.verbs()).toEqual(['rev-parse'])
  })

  it('存在但不是 git 仓库 → not_a_worktree，且绝不 add/commit', async () => {
    const stub = gitStub({
      insideFail: Object.assign(new Error('Command failed: git rev-parse'), {
        stderr: 'fatal: not a git repository (or any of the parent directories): .git'
      })
    })
    const error = await salvageOf(stub).catch((cause) => cause)
    expect(error.salvageCode).toBe('not_a_worktree')
    expect(error.message).toContain('不是一座 git 工作树')
    expect(stub.verbs()).toEqual(['rev-parse'])
  })

  it('rev-parse 回 false（在 .git 目录里等奇怪形状）→ not_a_worktree', async () => {
    const stub = gitStub({ inside: 'false\n' })
    await expect(salvageOf(stub)).rejects.toMatchObject({ salvageCode: 'not_a_worktree' })
    expect(stub.verbs()).toEqual(['rev-parse'])
  })
})

describe('D46 salvage：幂等——干净树绝不多落一笔', () => {
  it('status 为空 → committed:false，不 add 不 commit（也就永无 --allow-empty）', async () => {
    const stub = gitStub({ status: '' })
    const out = await salvageOf(stub)
    expect(out.committed).toBe(false)
    expect(out.dirty).toMatchObject({ total: 0 })
    expect(stub.verbs()).toEqual(['rev-parse', 'status'])
  })

  it('只有注释行（status.displayCommentPrefix 这类用户配置）也算干净', async () => {
    const stub = gitStub({
      status: '# branch.oid 38d27e5d\n# branch.head fleet-agent/agent-T-106\n'
    })
    const out = await salvageOf(stub)
    expect(out.committed).toBe(false)
    expect(stub.verbs()).toEqual(['rev-parse', 'status'])
  })

  it('status 读失败 → status_failed，停在读侧，工作树一个字没动', async () => {
    const stub = gitStub({
      statusFail: Object.assign(new Error('Command failed'), {
        stderr: 'fatal: unable to read tree (deadbeef)'
      })
    })
    const error = await salvageOf(stub).catch((cause) => cause)
    expect(error.salvageCode).toBe('status_failed')
    expect(error.message).toContain('没有读到清单就不动手')
    expect(stub.verbs()).toEqual(['rev-parse', 'status'])
  })

  it('再点一次（第二次仍是干净树）仍然不产生提交', async () => {
    const stub = gitStub({ status: '' })
    const salvager = salvagerWith(stub)
    const first = await salvager.salvage({ worktreePath: WORKTREE, taskId: 'T-106' })
    const second = await salvager.salvage({ worktreePath: WORKTREE, taskId: 'T-106' })
    expect(first.committed).toBe(false)
    expect(second.committed).toBe(false)
    expect(stub.verbs().filter((verb) => verb === 'commit')).toHaveLength(0)
  })
})

describe('D46 salvage：只 add + commit，别的什么都不做', () => {
  it('脏树 → 恰好五次 git：rev-parse / status / add / commit / rev-parse HEAD', async () => {
    const stub = gitStub({ status: DIRTY_T106 })
    const out = await salvageOf(stub)
    expect(out.committed).toBe(true)
    expect(out.commit).toBe('9c67ef5f')
    expect(out.dirty).toMatchObject({ total: 6, staged: 3, unstaged: 1, untracked: 2 })
    expect(stub.calls.map((call) => call.args)).toEqual([
      ['--no-optional-locks', 'rev-parse', '--is-inside-work-tree'],
      ['--no-optional-locks', 'status', '--porcelain', UNTRACKED_ALL_FLAG],
      ['add', '-A', '--'],
      ['commit', '-m', out.subject, '-m', expect.any(String)],
      ['--no-optional-locks', 'rev-parse', '--short', 'HEAD']
    ])
  })

  it('cwd 每次都是传入的那座工作树，命令里不出现 -C / 路径拼接', async () => {
    const stub = gitStub({ status: DIRTY_T106 })
    await salvageOf(stub)
    for (const call of stub.calls) {
      expect(call.cwd).toBe(WORKTREE)
      expect(call.file).toBe('git')
      expect(call.args).not.toContain('-C')
    }
  })

  it('读侧带 --no-optional-locks，写侧不带（add/commit 必须拿锁）', async () => {
    const stub = gitStub({ status: DIRTY_T106 })
    await salvageOf(stub)
    for (const call of stub.calls) {
      const isWrite = call.args[0] === 'add' || call.args[0] === 'commit'
      expect(call.args.includes('--no-optional-locks')).toBe(!isWrite)
    }
  })

  it('只允许四个 git 子命令：rev-parse / status / add / commit（多一个就是越界）', async () => {
    const stub = gitStub({ status: DIRTY_T106 })
    await salvageOf(stub)
    expect([...new Set(stub.verbs())].sort()).toEqual(['add', 'commit', 'rev-parse', 'status'])
    // 路径只走 cwd，命令行里没有 -C / --git-dir / --work-tree 这类改指目标的旗标。
    for (const call of stub.calls) {
      expect(call.args).not.toContain('-C')
      expect(call.args.join(' ')).not.toMatch(/--(git-dir|work-tree|super-prefix)/)
    }
  })

  it('不绕过质量门：写命令里没有 --no-verify / --no-gpg-sign / --allow-empty', async () => {
    const stub = gitStub({ status: DIRTY_T106 })
    await salvageOf(stub)
    const writeArgs = stub.calls
      .filter((call) => call.args[0] === 'add' || call.args[0] === 'commit')
      .map((call) => call.args.join(' '))
      .join(' | ')
    for (const flag of ['--no-verify', '--no-gpg-sign', '--allow-empty', '--amend', '-a ']) {
      expect(writeArgs, `抢救不该带 ${flag}`).not.toContain(flag)
    }
  })

  it('写侧超时比读侧宽松（大仓 add 确实慢）', async () => {
    const stub = gitStub({ status: DIRTY_T106 })
    await salvageOf(stub)
    const readTimeout = stub.calls[0].timeout
    const writeTimeout = stub.calls.find((call) => call.args[0] === 'commit').timeout
    expect(writeTimeout).toBeGreaterThan(readTimeout)
  })

  it('文件清单来自同一批 porcelain 行（计数 6 项，重命名取新路径，目录条目原样）', async () => {
    const stub = gitStub({ status: DIRTY_T106 })
    const out = await salvageOf(stub)
    expect(out.files).toEqual([
      'worker/main.mjs',
      'worker/github/token-shape.mjs',
      'worker/secrets-inject.test.mjs',
      'worker/secrets-probe.test.mjs',
      'docs/scratch/',
      'worker/host/new.mjs'
    ])
  })
})

describe('D46 salvage：commit message 自证来源', () => {
  it('subject 点名任务、写明「由舰队代为收拢，非 agent 自提交」', () => {
    const { subject, message } = buildSalvageCommitMessage('T-106', {
      total: 6,
      staged: 2,
      unstaged: 4,
      untracked: 3
    })
    expect(subject).toBe(
      'chore(fleet): salvage 未提交改动（T-106 由舰队代为收拢，非 agent 自提交）'
    )
    expect(subject.length).toBeLessThanOrEqual(72)
    expect(message).toContain('未 push、未 merge、未删工作树')
    expect(message).toContain('这不是 agent 自己的提交')
    expect(message).toContain('已暂存 2 · 未 add 4 · 未跟踪 3')
  })

  it('实际提交带的是这条 message（subject + 计数正文两段 -m）', async () => {
    const stub = gitStub({ status: DIRTY_T106 })
    const out = await salvageOf(stub)
    const commitArgs = stub.calls.find((call) => call.args[0] === 'commit').args
    expect(commitArgs[2]).toBe(out.subject)
    expect(commitArgs[2]).toContain('非 agent 自提交')
    expect(commitArgs[4]).toContain('共 6 项')
  })
})

describe('D46 salvage：写侧失败不回滚、不谎报', () => {
  it('add 被 index.lock 挡住 → add_failed，不带 commit 尝试，文案给可操作提示', async () => {
    const stub = gitStub({
      status: DIRTY_T106,
      addFail: Object.assign(new Error('Command failed'), {
        stderr: "fatal: Unable to create '.../.git/index.lock': File exists."
      })
    })
    const error = await salvageOf(stub).catch((cause) => cause)
    expect(error.salvageCode).toBe('add_failed')
    expect(error.message).toContain('index.lock')
    expect(stub.verbs()).toEqual(['rev-parse', 'status', 'add'])
  })

  it('commit 被钩子拦 → commit_failed；已做的 add 不回滚（不再 spawn reset/rm --cached）', async () => {
    const stub = gitStub({
      status: DIRTY_T106,
      commitFail: Object.assign(new Error('Command failed'), {
        stderr: 'pre-commit hook failed (add --no-verify to bypass)'
      })
    })
    const error = await salvageOf(stub).catch((cause) => cause)
    expect(error.salvageCode).toBe('commit_failed')
    expect(error.message).toContain('已暂存但没落提交')
    expect(stub.verbs()).toEqual(['rev-parse', 'status', 'add', 'commit'])
  })

  it('提交已落地但取 SHA 失败 → 仍报 committed:true（commit:null），绝不报「抢救失败」', async () => {
    const stub = gitStub({ status: DIRTY_T106, headFail: Object.assign(new Error('boom'), {}) })
    const out = await salvageOf(stub)
    expect(out.committed).toBe(true)
    expect(out.commit).toBeNull()
    expect(stub.verbs()).toEqual(['rev-parse', 'status', 'add', 'commit', 'rev-parse'])
  })

  it('每条失败分支抛出的 code 都在导出清单里（新增分支要显式登记）', async () => {
    const cases = [
      { script: {}, input: { worktreePath: '' }, directGit: openGate, want: 'missing_worktree' },
      { script: {}, input: { taskId: 'bad id' }, directGit: openGate, want: 'bad_task_id' },
      { script: {}, input: {}, directGit: closedGate, want: 'gate_closed' },
      { script: { inside: 'false\n' }, input: {}, directGit: openGate, want: 'not_a_worktree' },
      {
        script: { statusFail: new Error('x') },
        input: {},
        directGit: openGate,
        want: 'status_failed'
      },
      { script: { addFail: new Error('x') }, input: {}, directGit: openGate, want: 'add_failed' },
      {
        script: { commitFail: new Error('x') },
        input: {},
        directGit: openGate,
        want: 'commit_failed'
      }
    ]
    for (const item of cases) {
      const stub = gitStub({ status: DIRTY_T106, ...item.script })
      const error = await salvagerWith(stub, item.directGit)
        .salvage({ worktreePath: WORKTREE, taskId: 'T-106', ...item.input })
        .catch((cause) => cause)
      expect(error).toBeInstanceOf(SalvageError)
      expect(error.salvageCode).toBe(item.want)
      expect(SALVAGE_ERROR_CODES).toContain(error.salvageCode)
      expect(error.message).toMatch(/抢救失败|allowLocalDirectGit/)
    }
    expect(SALVAGE_EVENT_KIND).toBe('salvage')
  })
})

describe('D48：未跟踪按文件计 + 截断护栏（行为面不许变，只改计数精度）', () => {
  /** n 行摊开后的未跟踪条目（`-uall` 的形状：一行一个文件）。 */
  const untracked = (n) =>
    Array.from({ length: n }, (_, i) => `?? acceptance/case-${i}.md`).join('\n')

  it('status 带 --untracked-files=all（少了它整棵目录折成一行，真机报 1 实际 14）', async () => {
    const stub = gitStub({ status: untracked(14) })
    const out = await salvageOf(stub)
    expect(stub.calls[1].args).toContain(UNTRACKED_ALL_FLAG)
    expect(out.dirty.untracked).toBe(14)
    expect(out.dirty.total).toBe(14)
  })

  it('未跟踪目录摊开后计数为 N 而不是 1，清单也逐条列出（折叠行仍然能解析）', async () => {
    const spread = await salvageOf(gitStub({ status: untracked(14) }))
    expect(spread.dirty.total).toBe(14)
    expect(spread.files).toHaveLength(14)
    expect(spread.files[0]).toBe('acceptance/case-0.md')
    // 折叠形状（老 `-u=normal` / 别的 git 版本）仍然读得懂，只是只有 1 行——不会因为换了旗标就崩。
    const folded = await salvageOf(gitStub({ status: '?? acceptance/' }))
    expect(folded.dirty.total).toBe(1)
    expect(folded.files).toEqual(['acceptance/'])
  })

  it('超过阈值：truncated 为真、不抛、进 commit 的正文写「至少」而不是假精确数', async () => {
    const stub = gitStub({ status: untracked(4000) })
    const out = await salvageOf(stub)
    expect(out.committed).toBe(true)
    expect(out.dirty).toMatchObject({
      total: SALVAGE_DIRTY_COUNT_MAX,
      truncated: true,
      truncatedAt: 500
    })
    // 返回值与事件面都不该塞进 4000 行：清单仍受 SALVAGE_FILE_LIST_MAX(20) 管。
    expect(out.files).toHaveLength(20)
    const commitArgs = stub.calls.find((call) => call.args[0] === 'commit').args
    expect(commitArgs[4]).toContain('至少 500 项')
    expect(commitArgs[4]).toContain('计数在 500 项处截断')
    expect(commitArgs[4]).not.toContain('共 500 项')
  })

  it('截断不改变行为面：仍然恰好 add + commit，不 push、不改状态判定', async () => {
    const stub = gitStub({ status: untracked(4000) })
    await salvageOf(stub)
    expect(stub.verbs()).toEqual(['rev-parse', 'status', 'add', 'commit', 'rev-parse'])
  })

  it('未截断时正文仍是「共 N 项」（既有措辞逐字节不变）', async () => {
    const stub = gitStub({ status: untracked(14) })
    await salvageOf(stub)
    expect(stub.calls.find((call) => call.args[0] === 'commit').args[4]).toContain('共 14 项')
  })

  it('干净树仍然 committed:false（-uall 不会把干净树读成脏：空目录 git 本就不列）', async () => {
    const stub = gitStub({ status: '' })
    const out = await salvageOf(stub)
    expect(out.committed).toBe(false)
    expect(out.dirty.truncated).toBeUndefined()
    expect(stub.verbs()).toEqual(['rev-parse', 'status'])
  })

  it('buildSalvageCommitMessage 只有 truncated:true 才改写措辞', () => {
    const plain = buildSalvageCommitMessage('T-108', { total: 14, untracked: 14 }).body
    expect(plain).toContain('共 14 项')
    const cut = buildSalvageCommitMessage('T-108', {
      total: 500,
      untracked: 500,
      truncated: true,
      truncatedAt: 500
    }).body
    expect(cut).toContain('至少 500 项')
    // 下界不能冒充实数：任何「共 N 项」的写法都不许出现在截断分支里。
    expect(cut).not.toMatch(/共 500 项/)
  })

  it('maxDirtyCount 非正数 → 构造期 TypeError', () => {
    for (const bad of [0, -3, Number.NaN]) {
      expect(() =>
        createWorktreeSalvager({
          execFile: gitStub().execFile,
          directGit: openGate,
          maxDirtyCount: bad
        })
      ).toThrow(TypeError)
    }
  })
})

describe('D46：porcelain 路径解析', () => {
  it('重命名取新路径、引号路径去壳、注释与空行跳过、超出上限截断', () => {
    expect(parsePorcelainPaths('R  a.mjs -> b.mjs\n?? "CJK 目录/文件 名.mjs"\n')).toEqual([
      'b.mjs',
      'CJK 目录/文件 名.mjs'
    ])
    expect(parsePorcelainPaths('# branch.oid x\n\n M a.mjs')).toEqual(['a.mjs'])
    expect(parsePorcelainPaths(null)).toEqual([])
    const many = Array.from({ length: 30 }, (_, i) => `?? f${i}.mjs`).join('\n')
    const list = parsePorcelainPaths(many)
    expect(list).toHaveLength(20)
    expect(list[0]).toBe('f0.mjs')
    expect(list.at(-1)).toBe('f19.mjs')
  })
})
