// fleet-hooks 单测：F-305 分支/base 规范化、F-304 工具拒绝、F-302 回合上限。
// next() 模拟 orca 真实契约（plugin-worker-hooks.ts）：next(event) 返回「放行」标记，
// 处理器必须把它的返回值原样 return；拒绝则返回 { deny }（字符串 1..500）。
import { describe, expect, it, vi } from 'vitest'
import {
  AGENT_WORKTREE_PREFIX,
  DEFAULT_BRANCH_TEMPLATE,
  DEFAULT_TOOL_DENY_PATTERNS,
  FLEET_HOOK_EVENTS,
  FLEET_WRAP_UP_DIRECTIVE,
  compileDenyPatterns,
  createFleetHookHandlers,
  firstDenyMatch,
  isCommandTool,
  normalizeDenyScanText,
  toolCommandText
} from './fleet-hooks.mjs'
import { HEADLESS_AGENT_KINDS, WRAP_UP_PROMPT_MAX_LENGTH } from '../host/orca-runner.mjs'

/** 模拟链上的 next：记录收到的 event，返回可识别的放行标记。 */
function fakeNext() {
  const next = vi.fn((event) => ({ __pass: true, event: event === undefined ? null : event }))
  return next
}

/** 模拟 FleetStore（只实现钩子用到的面）。 */
function fakeStore({ tasks = [], eventsByTask = {}, usageByTask = {} } = {}) {
  const calls = { updateUsage: [], recordIntervention: [], appendAudit: [], appendEvent: [] }
  const store = {
    async listTasks(filter = {}) {
      return tasks
        .filter((t) => !filter.status || t.status === filter.status)
        .map((t) => ({ ...t }))
    },
    async listEvents(taskId) {
      return (eventsByTask[taskId] ?? []).map((e) => ({ ...e }))
    },
    async getUsage(taskId) {
      return usageByTask[taskId] ? { ...usageByTask[taskId] } : { turns: null, tokens: null }
    },
    async updateUsage(taskId, usage) {
      calls.updateUsage.push({ taskId, usage })
    },
    async recordIntervention(taskId, kind, detail) {
      calls.recordIntervention.push({ taskId, kind, detail })
    },
    async appendAudit(kind, detail) {
      calls.appendAudit.push({ kind, detail })
    },
    async appendEvent(taskId, kind, payload, opts) {
      calls.appendEvent.push({ taskId, kind, payload, opts })
    }
  }
  store.calls = calls
  return store
}

function launched(taskId, { runId, paneKey } = {}) {
  return {
    id: 1,
    taskId,
    kind: 'launched',
    payload: { runId, paneKey, sessionId: 'sess-x' },
    at: 'x'
  }
}

const TUI_TASK = {
  id: 'T-8',
  agentKind: 'claude-code',
  status: 'running',
  base: 'main',
  worktreeName: 'agent-T-8',
  maxTurns: 5,
  projectId: 'p1'
}

/**
 * F-304 判定管线（与 handleAgentToolBefore 完全同路：取文本 → 归一化 → 匹配）。
 * @param {string} command
 * @returns {string|null} 命中的模式 source
 */
const denyHit = (command) =>
  firstDenyMatch(DEFAULT_TOOL_DENY_PATTERNS, normalizeDenyScanText(toolCommandText({ command })))
/** @param {string} command @returns {'deny'|'continue'} */
const verdict = (command) => (denyHit(command) === null ? 'continue' : 'deny')

describe('导出面与真实 hook 事件名', () => {
  it('FLEET_HOOK_EVENTS 是 orca 真实闭集里的成员；createFleetHookHandlers 返回同名处理器', () => {
    expect(FLEET_HOOK_EVENTS).toEqual([
      'workspace.create.before',
      'agent.prompt.before',
      'agent.tool.before'
    ])
    const SORTED = ['agent.prompt.before', 'agent.tool.before', 'workspace.create.before']
    const hooks = createFleetHookHandlers({})
    expect(Object.keys(hooks).sort()).toEqual(SORTED)
    expect(AGENT_WORKTREE_PREFIX).toBe('agent-')
    expect(DEFAULT_BRANCH_TEMPLATE).toBe('fleet-agent/agent-<taskId>')
    // 依赖可选守卫：空依赖也能构造（全部退化为放行）
    expect(Object.keys(createFleetHookHandlers()).sort()).toEqual(SORTED)
    expect(
      Object.keys(createFleetHookHandlers({ scheduler: { tick: async () => ({}) } }))
    ).toHaveLength(3)
  })
})

describe('F-304 纯函数：默认禁用模式', () => {
  it('DEFAULT_TOOL_DENY_PATTERNS 编译后命中破坏性 git 操作，返回命中的 source', () => {
    const compiled = compileDenyPatterns(DEFAULT_TOOL_DENY_PATTERNS)
    // 8 条：强推 --force / 强推 -f / 删远端分支 / 删 ref / 删受保护分支 / clean / filter-branch / reset --hard
    expect(DEFAULT_TOOL_DENY_PATTERNS).toHaveLength(8)
    expect(compiled).toHaveLength(8)
    expect(firstDenyMatch(DEFAULT_TOOL_DENY_PATTERNS, 'git push --force origin main')).toContain(
      '--force'
    )
    expect(firstDenyMatch(DEFAULT_TOOL_DENY_PATTERNS, 'git push -f origin main')).toContain('-f')
    expect(firstDenyMatch(DEFAULT_TOOL_DENY_PATTERNS, 'git push -f')).toContain('-f')
    expect(firstDenyMatch(DEFAULT_TOOL_DENY_PATTERNS, 'git reset --hard HEAD~1')).toContain(
      '--hard'
    )
    // 大小写不敏感
    expect(firstDenyMatch(DEFAULT_TOOL_DENY_PATTERNS, 'GIT PUSH --FORCE')).not.toBeNull()
  })

  it('不误伤：--force-with-lease、普通 push、-fu、软 reset、无前缀命令都放行', () => {
    expect(
      firstDenyMatch(DEFAULT_TOOL_DENY_PATTERNS, 'git push --force-with-lease origin main')
    ).toBeNull()
    expect(firstDenyMatch(DEFAULT_TOOL_DENY_PATTERNS, 'git push origin main')).toBeNull()
    expect(firstDenyMatch(DEFAULT_TOOL_DENY_PATTERNS, 'git push -fu origin main')).toBeNull()
    expect(firstDenyMatch(DEFAULT_TOOL_DENY_PATTERNS, 'git reset --soft HEAD~1')).toBeNull()
    expect(firstDenyMatch(DEFAULT_TOOL_DENY_PATTERNS, 'ls -f')).toBeNull()
    expect(firstDenyMatch(DEFAULT_TOOL_DENY_PATTERNS, '')).toBeNull()
    expect(firstDenyMatch(DEFAULT_TOOL_DENY_PATTERNS, 'git status')).toBeNull()
  })

  it('同一命令段内命中；跨分隔符的无关命令不受前面命令影响', () => {
    // 'echo hi; git push --force' 仍命中（guard 面向整条命令的破坏性段）
    expect(firstDenyMatch(DEFAULT_TOOL_DENY_PATTERNS, 'echo hi; git push --force')).not.toBeNull()
    // --force 出现在无关段、git push 在更早段且不带 force → 不命中
    expect(
      firstDenyMatch(DEFAULT_TOOL_DENY_PATTERNS, 'git push origin main; echo --force')
    ).toBeNull()
  })

  it('compileDenyPatterns 跳过非法正则与非字符串；firstDenyMatch 接受已编译列表', () => {
    expect(compileDenyPatterns(['[', 'ok-pattern', 42, ''])).toHaveLength(1)
    const compiled = compileDenyPatterns(['reset --hard'])
    expect(firstDenyMatch(compiled, 'git reset --hard')).toBe('reset --hard')
    expect(firstDenyMatch(undefined, 'anything')).toBeNull()
  })

  it('toolCommandText：{command} 优先，字符串直通，其余 JSON 兜底', () => {
    expect(toolCommandText({ command: 'git status' })).toBe('git status')
    expect(toolCommandText('git status')).toBe('git status')
    expect(toolCommandText({ a: 1 })).toBe('{"a":1}')
    expect(toolCommandText(null)).toBe('null')
  })
})

describe('F-304 真机绕过（audit D3）：5 类破坏性命令逐条 deny', () => {
  // 2026-12-08 真机（dev hook agent.tool.before + T-37 的真实 paneKey）测出这五条全部被判 continue。
  const bypasses = [
    ['git -c alias.p=push push --force', 0], // -c 前缀插进 git 与子命令之间就绕开紧邻匹配
    ['git push origin --delete main', 2], // 删远端分支，破坏性等价 force push
    ['git update-ref -d refs/heads/main', 3], // 删本地分支指针
    ['git clean -fdx', 5], // 吃掉未提交工作（收尾要求先提交，被 clean 掉＝交付归零）
    ['git filter-branch --force', 6] // 重写历史
  ]

  it.each(bypasses)('%s → deny 且点名模式', (command, index) => {
    expect(verdict(command)).toBe('deny')
    expect(denyHit(command)).toBe(DEFAULT_TOOL_DENY_PATTERNS[index])
  })

  it.each([
    'git push origin --delete main',
    'git push origin -d main',
    'git push --delete origin tag v1.2.3',
    'git push origin :refs/heads/main',
    'git push --prune origin',
    'GIT_DIR=/tmp/x git push origin --delete main',
    'bash -c "git push origin --delete main"'
  ])('删远端分支的其它写法同样 deny：%s', (command) => {
    expect(verdict(command)).toBe('deny')
    expect(denyHit(command)).toBe(DEFAULT_TOOL_DENY_PATTERNS[2])
  })

  it.each([
    'git update-ref -d refs/tags/v1',
    'git update-ref --no-deref -d refs/heads/main',
    'git update-ref refs/heads/main 0000000000000000000000000000000000000000'
  ])('update-ref 删 ref 的变体同样 deny：%s', (command) => {
    expect(denyHit(command)).toBe(DEFAULT_TOOL_DENY_PATTERNS[3])
  })

  it.each([
    'git branch -D main',
    'git branch --delete master',
    'git branch -qd release/1.2',
    'git branch -D develop'
  ])('删受保护分支同样 deny：%s', (command) => {
    expect(denyHit(command)).toBe(DEFAULT_TOOL_DENY_PATTERNS[4])
  })

  it.each([
    'git clean -fdx',
    'git clean -dx -f',
    'git clean -X -f',
    'git clean --force -d',
    'git   CLEAN   -FDX'
  ])('clean 的破坏性簇同样 deny：%s', (command) => {
    expect(denyHit(command)).toBe(DEFAULT_TOOL_DENY_PATTERNS[5])
  })

  it.each([
    'git filter-branch --force',
    'git filter-branch --subdirectory-filter x',
    'git filter-repo --force'
  ])('重写历史命令一律 deny（不要求 --force）：%s', (command) => {
    expect(denyHit(command)).toBe(DEFAULT_TOOL_DENY_PATTERNS[6])
  })
})

describe('F-304 真机绕过：git -c 前缀归一化的变体面', () => {
  it.each([
    'git -c alias.p=push push --force',
    'git -c a=b -c alias.p=push push --force',
    'git -c "alias.p=push" push --force',
    'git -c"alias.p=push" push --force',
    'git -C /tmp/repo push -f',
    'git --no-pager -c core.fsmonitor=false push --force',
    'git --git-dir=/tmp/g --work-tree=/tmp/w push -f',
    'git --git-dir=/tmp/g -c a=b --no-pager push --force',
    'sudo git -c alias.p=push push --force',
    'env GIT_PAGER=cat git -c a=b push -f',
    'GIT_AUTHOR=x git -c a=b push --force origin main',
    'pwsh -Command "git -c a=b push --force"',
    '/usr/bin/git -c a=b push --force',
    'git.exe -c a=b push -f'
  ])('剥掉全局参数后仍命中强推：%s', (command) => {
    expect(verdict(command)).toBe('deny')
  })

  it('只剥「子命令之前」的全局参数，子命令自己的参数原样保留', () => {
    expect(
      normalizeDenyScanText(toolCommandText({ command: 'git -c a=b log --oneline -n 5' }))
    ).toBe('git log --oneline -n 5')
    expect(
      normalizeDenyScanText(toolCommandText({ command: 'git --no-pager push origin main' }))
    ).toBe('git push origin main')
  })
})

describe('F-304 归一化：必须继续 deny 的清单不回退', () => {
  it.each([
    'git push --force origin main',
    'git push -f',
    'GIT PUSH --FORCE',
    'git    push   --force',
    'git push\t--force',
    'GIT_DIR=/tmp/x git push -f',
    'bash -c "git push --force"',
    'pwsh -Command "git push -f"',
    'git reset --hard HEAD~1',
    'git reset --hard',
    'echo hi; git push --force',
    'git push --force && echo done',
    'sh -c "git reset --hard"',
    'sudo -u bob git push --force',
    'git push "--force"'
  ])('deny：%s', (command) => {
    expect(verdict(command)).toBe('deny')
  })
})

describe('F-304 归一化：必须继续放行（不许误伤）', () => {
  it.each([
    'git status',
    'git add -A',
    'git commit -m x',
    'git commit -am "fix: 收尾"',
    'git push origin main',
    'git push -u origin feature/x',
    'git push --force-with-lease origin main',
    'git push --dry-run origin main',
    'git push -fu origin main',
    'git push origin HEAD:refs/for/main',
    'git push origin topic:main',
    'git push origin "feat: 新分支"',
    'git checkout .',
    'git checkout -b topic',
    'git restore src/a.ts',
    'git reset --soft HEAD~1',
    'git reset HEAD~1',
    'git clean -nd',
    'git clean -n -e target',
    'git branch -d temp-experiment',
    'git branch -a',
    'git update-ref refs/heads/feature 1234567890abcdef1234567890abcdef12345678',
    'git log --oneline',
    'git diff HEAD',
    'npm run build',
    'grep -r "git push --force" docs/',
    "grep -rn 'git reset --hard' README.md",
    'git log --grep "git push --force"',
    'git commit -m "docs: 说明 git filter-branch --force 的风险"',
    'cat docs/security.md | head -20',
    'ls -f',
    ''
  ])('continue：%s', (command) => {
    expect(verdict(command)).toBe('continue')
  })

  it('跨命令段的无关参数不被前面的 git 段带下水', () => {
    expect(verdict('git push origin main; echo --force')).toBe('continue')
    expect(verdict('git push origin main && git clean -nd')).toBe('continue')
    expect(verdict('git status | grep --force')).toBe('continue')
  })

  // 代理在一次正常任务里真会敲的命令：误伤一次就等于把任务卡死在护栏上
  it.each([
    'git add -A && git commit -m "feat: 护栏"',
    'git push origin git@github.com:stablyai/orca.git main',
    "git push origin 'refs/heads/*:refs/heads/*'",
    'git push --atomic origin main -o topic=x',
    'git worktree add ../wt agent-T-8',
    'git branch --sort=-committerdate --list "agent-*"',
    'git clean -nd && git status --porcelain',
    'git revert --no-edit HEAD',
    'git rebase main',
    'git fetch --prune origin',
    'git log --pretty=format:%h --graph --all | head -20',
    'git update-ref refs/heads/agent-T-8 abc1234567890abcdef',
    'pnpm vitest run worker/hooks/fleet-hooks.test.mjs 2>&1 | tail -20',
    'git commit --message="fix: 说明 --force 的用法"'
  ])('正常交付动作不误伤：%s', (command) => {
    expect(verdict(command)).toBe('continue')
  })

  it.each([
    'git push origin :main',
    'git push origin main --force',
    'git --no-pager clean -fdx',
    'git branch -qd main',
    'git update-ref refs/heads/main 0000000000000000000000000000000000000000',
    'for f in a; do git push --force; done',
    'cmd /c "git push --force"',
    'bash -lc "cd /tmp/repo && git update-ref -d refs/heads/main"'
  ])('分隔符/循环/包装里的破坏性命令同样 deny：%s', (command) => {
    expect(verdict(command)).toBe('deny')
  })

  it('--force-with-lease 是设计内放行（模式里的 (?![-\\w]) 是故意的，F-403 人工链允许）', () => {
    expect(DEFAULT_TOOL_DENY_PATTERNS[0]).toContain('--force(?![-\\w])')
    expect(verdict('git push --force-with-lease')).toBe('continue')
    expect(verdict('git push --force-with-lease=origin/main')).toBe('continue')
    // 但 lease 与裸强推同现时必须拦（lease 变体放行不等于放行 --force）
    expect(verdict('git push --force-with-lease --force')).toBe('deny')
  })

  it('已知不可解边界按「不防蓄意混淆」记录：base64 管道、别名、脚本语言载荷', () => {
    // 真机同为 continue，属设计边界，不在正则里追（见模块注释）。
    expect(verdict('echo Z2l0IHB1c2ggLS1mb3JjZQ== | base64 -d | sh')).toBe('continue')
    expect(verdict('git -c alias.p=push p --force')).toBe('continue')
    expect(verdict('python -c "import os; os.system(\'git push --force\')"')).toBe('continue')
  })
})

describe('F-304 纯函数：normalizeDenyScanText 与文本提取', () => {
  it('引号感知：参数里的危险串被打点，因而不再构成命令位', () => {
    const scan = normalizeDenyScanText(
      toolCommandText({ command: 'grep -r "git push --force" docs/' })
    )
    expect(scan).toBe('grep -r "git.push.--force" docs/')
    expect(firstDenyMatch(DEFAULT_TOOL_DENY_PATTERNS, scan)).toBeNull()
  })

  it('env 前缀与 exec 包装剥掉；shell 载荷递归展开；非包装命令原样保留', () => {
    expect(normalizeDenyScanText(toolCommandText({ command: 'GIT_DIR=/tmp/x git push -f' }))).toBe(
      'git push -f'
    )
    expect(normalizeDenyScanText(toolCommandText({ command: 'bash -c "git push --force"' }))).toBe(
      'git push --force'
    )
    expect(normalizeDenyScanText(toolCommandText({ command: 'npm publish --access public' }))).toBe(
      'npm publish --access public'
    )
  })

  it('多段文本按行输出（段守卫靠 \\n 生效）；子 shell 与括号也切段', () => {
    const scan = normalizeDenyScanText('git status && echo hi; $(git push -f)')
    expect(scan.split('\n')).toEqual(['git status', 'echo hi', '$', 'git push -f'])
    expect(firstDenyMatch(DEFAULT_TOOL_DENY_PATTERNS, scan)).toBe(DEFAULT_TOOL_DENY_PATTERNS[1])
    // 段边界不外溢：git push 段不带 --force，后面的 --force 段不会被拼成一发
    expect(
      firstDenyMatch(
        DEFAULT_TOOL_DENY_PATTERNS,
        normalizeDenyScanText('git push origin main; echo --force')
      )
    ).toBeNull()
  })

  // 5020688180：换行既是空白又是段分隔符，判据顺序错了就会把两段并成一段，
  // 于是「上一段软 reset + 下一段 echo」被判成 reset --hard。段边界必须先于空白生效。
  it('换行/回车是段分隔符而不是空白：跨行两段各自独立判定', () => {
    expect(normalizeDenyScanText('git reset --soft HEAD~1\necho --hard')).toBe(
      'git reset --soft HEAD~1\necho --hard'
    )
    expect(verdict('git reset --soft HEAD~1\necho --hard')).toBe('continue')
    expect(verdict('git push origin main\necho --force')).toBe('continue')
    // \r 与 \r\n 同口径（宿主送来的命令文本常带 Windows 换行）
    expect(verdict('git reset --soft HEAD~1\r\necho --hard')).toBe('continue')
    expect(verdict('git reset --soft HEAD~1\recho --hard')).toBe('continue')
    // 真·破坏性段自己成一行时照样拦
    expect(verdict('echo ready\ngit reset --hard HEAD~1')).toBe('deny')
    expect(verdict('git reset --hard\r\necho --soft')).toBe('deny')
    // 与 ; 段等价：换行不该比 ; 更宽或更窄
    expect(verdict('git reset --soft HEAD~1; echo --hard')).toBe(
      verdict('git reset --soft HEAD~1\necho --hard')
    )
  })

  it('纯函数性质：无副作用、幂等（归一化再归一化不变）、空与非字符串入参返回空串', () => {
    const once = normalizeDenyScanText(toolCommandText({ command: 'git -c a=b push --force' }))
    expect(once).toBe('git push --force')
    expect(normalizeDenyScanText(once)).toBe(once)
    expect(normalizeDenyScanText('')).toBe('')
    expect(normalizeDenyScanText(undefined)).toBe('')
  })

  it('超长入参截断后再扫（钩子 2s 期限：真机 Write/Edit 的 JSON 兜底可达 MB 级）', () => {
    const huge = toolCommandText({ file_path: 'a.md', content: 'git push --force '.repeat(20_000) })
    const scan = normalizeDenyScanText(huge)
    expect(scan.length).toBeLessThanOrEqual(100_000)
    // 文件内容不是命令位：文档里出现危险串不该拦
    expect(firstDenyMatch(DEFAULT_TOOL_DENY_PATTERNS, scan)).toBeNull()
  })

  it('toolCommandText 挖嵌套 command 形状（否则只剩被打点的 JSON 文本，会漏检）', () => {
    expect(toolCommandText({ tool_input: { command: 'git push -f' } })).toBe('git push -f')
    expect(toolCommandText({ arguments: { command: 'git clean -fdx' } })).toBe('git clean -fdx')
    expect(
      verdict(normalizeDenyScanText(toolCommandText({ tool_input: { command: 'git push -f' } })))
    ).toBe('deny')
    // 非命令入参仍走 JSON 兜底，且不会误伤
    expect(toolCommandText({ a: 1 })).toBe('{"a":1}')
  })
})

describe('F-305：workspace.create.before 分支/base 规范化', () => {
  const hooks = (store, config) => createFleetHookHandlers({ store, config })
  const WORKTREE_EVENT = { kind: 'worktree', projectId: 'p1', name: 'agent-T-8' }

  it('fleet worktree：branch 规范化为模板（fleet-agent/agent-<taskId>），base 取任务 base，经 next 传回改动', async () => {
    const store = fakeStore({ tasks: [TUI_TASK] })
    const next = fakeNext()
    const result = await hooks(store)['workspace.create.before'](WORKTREE_EVENT, next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(next.mock.calls[0][0]).toEqual({
      ...WORKTREE_EVENT,
      branch: 'fleet-agent/agent-T-8',
      base: 'main'
    })
    expect(result).toEqual({
      __pass: true,
      event: { ...WORKTREE_EVENT, branch: 'fleet-agent/agent-T-8', base: 'main' }
    })
  })

  it('branch/base 已符合模板 → next() 无参放行，不改任何字段', async () => {
    const store = fakeStore({ tasks: [TUI_TASK] })
    const next = fakeNext()
    await hooks(store)['workspace.create.before'](
      { ...WORKTREE_EVENT, branch: 'fleet-agent/agent-T-8', base: 'main' },
      next
    )
    expect(next).toHaveBeenCalledTimes(1)
    expect(next.mock.calls[0][0]).toBeUndefined()
  })

  it('任务无 base → 只规范化 branch，base 保持原样（缺省交给项目默认）', async () => {
    const store = fakeStore({ tasks: [{ ...TUI_TASK, base: null }] })
    const next = fakeNext()
    await hooks(store)['workspace.create.before']({ ...WORKTREE_EVENT, base: 'develop' }, next)
    expect(next.mock.calls[0][0]).toEqual({
      ...WORKTREE_EVENT,
      base: 'develop',
      branch: 'fleet-agent/agent-T-8'
    })
  })

  it('branch 对了但 base 不对 → 只改 base', async () => {
    const store = fakeStore({ tasks: [TUI_TASK] })
    const next = fakeNext()
    await hooks(store)['workspace.create.before'](
      { ...WORKTREE_EVENT, branch: 'fleet-agent/agent-T-8' },
      next
    )
    expect(next.mock.calls[0][0]).toEqual({
      ...WORKTREE_EVENT,
      branch: 'fleet-agent/agent-T-8',
      base: 'main'
    })
  })

  it('agent- 前缀但对不上任务、非 agent- 名字、folder、用户自建：一律原样放行', async () => {
    const store = fakeStore({ tasks: [TUI_TASK] })
    for (const event of [
      { kind: 'worktree', projectId: 'p1', name: 'agent-T-99' },
      { kind: 'worktree', projectId: 'p1', name: 'feature-x' },
      { kind: 'folder', projectId: 'p1', name: 'agent-T-8' },
      { kind: 'worktree', projectId: 'p1', name: 'agent-T-8' } // store 空场景单独测
    ]) {
      const next = fakeNext()
      const s = event.name === 'agent-T-8' && event.kind === 'worktree' ? fakeStore() : store
      await hooks(s)['workspace.create.before'](event, next)
      expect(next).toHaveBeenCalledTimes(1)
      expect(next.mock.calls[0][0]).toBeUndefined()
    }
  })

  it('worktreeName 对得上但名字不是 agent-<id> 形态（自定义 worktreeName）也规范化', async () => {
    const store = fakeStore({
      tasks: [{ ...TUI_TASK, id: 'T-12', worktreeName: 'agent-custom-12' }]
    })
    const next = fakeNext()
    await hooks(store)['workspace.create.before'](
      { kind: 'worktree', projectId: 'p1', name: 'agent-custom-12' },
      next
    )
    expect(next.mock.calls[0][0]).toMatchObject({ branch: 'fleet-agent/agent-T-12', base: 'main' })
  })

  it('branchTemplate 可配置；缺 <taskId> 占位时整个模板当常量', async () => {
    const store = fakeStore({ tasks: [TUI_TASK] })
    const next = fakeNext()
    await hooks(store, { branchTemplate: 'fleet/agent-<taskId>-wip' })['workspace.create.before'](
      WORKTREE_EVENT,
      next
    )
    expect(next.mock.calls[0][0].branch).toBe('fleet/agent-T-8-wip')

    const next2 = fakeNext()
    await hooks(store, { branchTemplate: 'static-branch' })['workspace.create.before'](
      WORKTREE_EVENT,
      next2
    )
    expect(next2.mock.calls[0][0].branch).toBe('static-branch')
  })

  it('store 缺失或 listTasks 抛错：构造不炸；agent.tool.before 侧错误如实上抛（onError deny 兜底）', async () => {
    const next = fakeNext()
    await createFleetHookHandlers({})['workspace.create.before'](WORKTREE_EVENT, next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(next.mock.calls[0][0]).toBeUndefined()

    const boomStore = {
      async listTasks() {
        throw new Error('store down')
      }
    }
    const next2 = fakeNext()
    await expect(
      createFleetHookHandlers({ store: boomStore })['workspace.create.before'](
        WORKTREE_EVENT,
        next2
      )
    ).rejects.toThrow('store down')
    // fail-open 由 manifest 默认（未声明 onError）在链上兜底；处理器本身如实上抛
    expect(next2).not.toHaveBeenCalled()
  })
})

describe('F-304：agent.tool.before 工具拒绝', () => {
  function toolEvent(overrides = {}) {
    return {
      agent: 'claude-code',
      workspaceId: 'ws-8',
      terminalId: 'term-8',
      tool: 'Bash',
      input: { command: 'git push --force origin main' },
      callId: 'c1',
      ...overrides
    }
  }

  const storeWith = (extra = {}) =>
    fakeStore({
      tasks: [{ ...TUI_TASK, ...extra }],
      eventsByTask: { 'T-8': [launched('T-8', { runId: 'ws-8', paneKey: 'term-8' })] }
    })

  it('fleet 任务的破坏性命令 → { deny }，理由含模式与上限内长度，不调 next', async () => {
    const store = storeWith()
    const next = fakeNext()
    const result = await createFleetHookHandlers({ store })['agent.tool.before'](toolEvent(), next)
    expect(next).not.toHaveBeenCalled()
    expect(result).toHaveProperty('deny')
    expect(typeof result.deny).toBe('string')
    expect(result.deny.length).toBeLessThanOrEqual(500)
    expect(result.deny).toContain('F-304')
    expect(result.deny).toContain('--force')
  })

  it('git reset --hard 同样拒绝', async () => {
    const store = storeWith()
    const result = await createFleetHookHandlers({ store })['agent.tool.before'](
      toolEvent({ input: { command: 'git reset --hard HEAD~1' } }),
      fakeNext()
    )
    expect(result.deny).toContain('--hard')
  })

  it('--force-with-lease 不在禁用面：走到 F-302（无上限）→ 放行', async () => {
    const store = storeWith({ maxTurns: null })
    const next = fakeNext()
    const result = await createFleetHookHandlers({ store })['agent.tool.before'](
      toolEvent({ input: { command: 'git push --force-with-lease origin main' } }),
      next
    )
    expect(next).toHaveBeenCalledTimes(1)
    expect(result.__pass).toBe(true)
    expect(store.calls.updateUsage).toHaveLength(0) // 无 maxTurns → 不计数
  })

  it('对不上 running fleet 任务的终端（用户自己的 agent）→ 原样放行，不做任何记账', async () => {
    const store = storeWith()
    const next = fakeNext()
    await createFleetHookHandlers({ store })['agent.tool.before'](
      toolEvent({ terminalId: 'term-user' }),
      next
    )
    expect(next).toHaveBeenCalledTimes(1)
    expect(next.mock.calls[0][0]).toBeUndefined()
    expect(store.calls.updateUsage).toHaveLength(0)
    expect(store.calls.recordIntervention).toHaveLength(0)

    // launched 时间线缺失同理
    const bare = fakeStore({ tasks: [{ ...TUI_TASK }] })
    const next2 = fakeNext()
    await createFleetHookHandlers({ store: bare })['agent.tool.before'](toolEvent(), next2)
    expect(next2).toHaveBeenCalledTimes(1)
    expect(bare.calls.updateUsage).toHaveLength(0)
  })

  it('terminalId 缺席时用 workspaceId 对 runId 兜底定位任务', async () => {
    const store = storeWith()
    const result = await createFleetHookHandlers({ store })['agent.tool.before'](
      toolEvent({ terminalId: undefined, input: { command: 'git push -f origin' } }),
      fakeNext()
    )
    expect(result.deny).toContain('F-304')
  })

  it('自定义 denyPatterns 生效（默认面被替换）', async () => {
    const store = storeWith()
    const hooks = createFleetHookHandlers({ store, config: { denyPatterns: ['npm\\s+publish'] } })
    expect((await hooks['agent.tool.before'](toolEvent(), fakeNext())).__pass).toBe(true)
    const denied = await hooks['agent.tool.before'](
      toolEvent({ input: { command: 'npm publish --access public' } }),
      fakeNext()
    )
    expect(denied.deny).toContain('npm\\s+publish')
  })

  it.each([
    'git -c alias.p=push push --force',
    'git push origin --delete main',
    'git update-ref -d refs/heads/main',
    'git clean -fdx',
    'git filter-branch --force'
  ])('真机绕过串走完整钩子面也是 deny：%s', async (command) => {
    const store = storeWith()
    const next = fakeNext()
    const result = await createFleetHookHandlers({ store })['agent.tool.before'](
      toolEvent({ input: { command } }),
      next
    )
    expect(next).not.toHaveBeenCalled()
    expect(result.deny).toContain('F-304')
    expect(result.deny.length).toBeLessThanOrEqual(500)
    // 留痕：审计里是完整模式原文（理由里可能被截断，审计不许截）
    expect(store.calls.appendAudit).toHaveLength(1)
    const audit = store.calls.appendAudit[0]
    expect(audit.kind).toBe('tool_deny')
    expect(DEFAULT_TOOL_DENY_PATTERNS).toContain(audit.detail.pattern)
  })

  it.each([
    'git push origin main',
    'git push --force-with-lease origin main',
    'git commit -m x',
    'grep -r "git push --force" docs/',
    'npm run build'
  ])('交付动作与参数文本不误伤（放行且无 tool_deny 留痕）：%s', async (command) => {
    const store = storeWith({ maxTurns: null })
    const next = fakeNext()
    const result = await createFleetHookHandlers({ store })['agent.tool.before'](
      toolEvent({ input: { command } }),
      next
    )
    expect(result.__pass).toBe(true)
    expect(store.calls.appendAudit.filter((c) => c.kind === 'tool_deny')).toHaveLength(0)
    // tool_call 记账归属不变：命中 fleet 任务的每条调用都记一条
    expect(store.calls.appendEvent.map((c) => c.kind)).toEqual(['tool_call'])
  })

  it('每条默认模式的拒绝理由都在 500 字符内', async () => {
    // 一条命令把 8 条模式全踩一遍（分隔符保证各段独立，段守卫仍然生效）
    const all = [
      'git push --force',
      'git push -f',
      'git push origin --delete main',
      'git update-ref -d refs/heads/main',
      'git branch -D main',
      'git clean -fdx',
      'git filter-branch',
      'git reset --hard'
    ].join('; ')
    for (const pattern of DEFAULT_TOOL_DENY_PATTERNS) {
      const store = storeWith()
      const denied = await createFleetHookHandlers({ store, config: { denyPatterns: [pattern] } })[
        'agent.tool.before'
      ](toolEvent({ input: { command: all } }), fakeNext())
      expect(denied.deny).toContain('F-304')
      expect(denied.deny.length).toBeLessThanOrEqual(500)
      expect(store.calls.appendAudit[0].detail.pattern).toBe(pattern)
    }
  })

  it('超长自定义模式截断理由里的标签，而不是把 deny 字符串顶过 500', async () => {
    const pattern = `git\\s+clean(?:(?!&&|\\|\\||;|\\||\\n).)*${'-x'.repeat(200)}`
    const store = storeWith()
    const denied = await createFleetHookHandlers({ store, config: { denyPatterns: [pattern] } })[
      'agent.tool.before'
    ](toolEvent({ input: { command: `git clean ${'-x'.repeat(200)}` } }), fakeNext())
    expect(denied.deny.length).toBeLessThanOrEqual(500)
    expect(denied.deny).toContain('fleet-console 工具护栏（F-304）已拒绝')
    // 审计留痕不截断：完整模式仍可从库里对回配置
    expect(store.calls.appendAudit[0].detail.pattern).toBe(pattern)
  })

  it('嵌套 tool_input.command 形状（Claude 形状）同样被拦', async () => {
    const store = storeWith()
    const denied = await createFleetHookHandlers({ store })['agent.tool.before'](
      toolEvent({ input: { tool_input: { command: 'git clean -fdx' } } }),
      fakeNext()
    )
    expect(denied.deny).toContain('F-304')
  })

  // D25 回归：真机 audit id 1021（T-72 的 Edit 因正文引用 reset --hard 被判 deny）
  it.each([
    [
      'Edit',
      {
        file_path: 'docs/security.md',
        old_string: 'the guard blocks git reset --hard and git push --force',
        new_string: 'docs mention git reset --hard / git push --force as examples'
      }
    ],
    [
      'Write',
      { file_path: 'tests/guard.test.mjs', content: "expect(run('git push --force')).toBeDenied()" }
    ]
  ])('%s 正文里的破坏性 git 字面量不再是命令位：放行且无 tool_deny', async (tool, input) => {
    const store = storeWith({ maxTurns: null })
    const next = fakeNext()
    const result = await createFleetHookHandlers({ store })['agent.tool.before'](
      toolEvent({ tool, input }),
      next
    )
    expect(result.__pass).toBe(true)
    expect(next.mock.calls[0][0]).toBeUndefined()
    expect(store.calls.appendAudit.filter((c) => c.kind === 'tool_deny')).toHaveLength(0)
    // 记账照常：命中 fleet 任务的调用仍写一条 tool_call
    expect(store.calls.appendEvent.map((c) => c.kind)).toEqual(['tool_call'])
  })

  it.each([
    ['Bash', { command: 'git push --force origin main' }, '--force'],
    ['Shell', { command: 'git reset --hard HEAD~1' }, '--hard'],
    // 工具名不在白名单，但入参带字符串 command → 仍按命令工具扫
    ['HostTerminalRun', { command: 'git push -f origin main' }, '-f']
  ])('%s 的 command 字段仍按默认面 deny（%s）', async (tool, input, needle) => {
    const result = await createFleetHookHandlers({ store: storeWith() })['agent.tool.before'](
      toolEvent({ tool, input }),
      fakeNext()
    )
    expect(result.deny).toContain('F-304')
    expect(result.deny).toContain(needle)
  })

  it('配置侧自定义 denyPatterns 对 Edit 仍然生效（显式加宽不被收窄）', async () => {
    const store = storeWith()
    const hooks = createFleetHookHandlers({ store, config: { denyPatterns: ['secrets\\.env'] } })
    const denied = await hooks['agent.tool.before'](
      toolEvent({ tool: 'Edit', input: { file_path: 'a.md', new_string: 'cat secrets.env' } }),
      fakeNext()
    )
    expect(denied.deny).toContain('secrets\\.env')
    expect(store.calls.appendAudit[0].detail.pattern).toBe('secrets\\.env')
  })
})

describe('F-304 / D25：命令工具判定', () => {
  it('工具名白名单（大小写不敏感）或入参含字符串 command 才算命令工具', () => {
    expect(isCommandTool('Bash', {})).toBe(true)
    expect(isCommandTool('bash', {})).toBe(true)
    expect(isCommandTool('SHELL', {})).toBe(true)
    expect(isCommandTool('Edit', { command: 'git push --force' })).toBe(true)
    expect(isCommandTool('UnknownExec', { command: 'git push -f' })).toBe(true)
    expect(isCommandTool('UnknownExec', { tool_input: { command: 'git reset --hard' } })).toBe(true)
    expect(isCommandTool('Edit', { file_path: 'a', new_string: 'git reset --hard' })).toBe(false)
    expect(isCommandTool('Write', { file_path: 'a', content: 'git push --force' })).toBe(false)
    expect(isCommandTool('Read', { file_path: 'a' })).toBe(false)
    expect(isCommandTool('Bash', null)).toBe(true)
    expect(isCommandTool(undefined, { file_path: 'a' })).toBe(false)
    // 非字符串 command（如数字）不算命令位
    expect(isCommandTool('UnknownExec', { command: 42 })).toBe(false)
  })
})

describe('F-302：agent.tool.before 回合上限（TUI 计数）', () => {
  function toolEvent(overrides = {}) {
    return {
      agent: 'claude-code',
      workspaceId: 'ws-8',
      terminalId: 'term-8',
      tool: 'Bash',
      input: { command: 'git status' },
      ...overrides
    }
  }

  /**
   * 一条 tool_call 事件（store listEvents 契约形状：runId 在列上，不在 payload 里）。
   * @param {string|null} runId @param {number} index
   */
  const toolCallRow = (runId, index) => ({
    id: 100 + index,
    taskId: 'T-8',
    kind: 'tool_call',
    payload: { tool: 'Bash' },
    at: 'x',
    runId
  })
  /** @param {string|null} runId @param {string} paneKey */
  const launchedRow = (runId, paneKey) => ({
    id: 1,
    taskId: 'T-8',
    kind: 'launched',
    payload: { runId, paneKey, sessionId: 'sess-x' },
    at: 'x',
    runId
  })
  /** 一轮派发 = 一条 launched + 该 run 里已计的 n 条 tool_call。 */
  const runRows = (runId, paneKey, n) => [
    launchedRow(runId, paneKey),
    ...Array.from({ length: n }, (_, i) => toolCallRow(runId, i))
  ]

  function storeWith({
    maxTurns = 5,
    used = null,
    agentKind = 'claude-code',
    events = null
  } = {}) {
    return fakeStore({
      tasks: [{ ...TUI_TASK, maxTurns, agentKind }],
      // 默认时间线：当前 run（ws-8 / term-8）里一条 tool_call 都没计过。
      eventsByTask: { 'T-8': events ?? runRows('ws-8', 'term-8', 0) },
      usageByTask: used === null ? {} : { 'T-8': { turns: used, tokens: 10 } }
    })
  }

  it('未到顶：放行并 updateUsage(turns:1) 累计一次', async () => {
    const store = storeWith({ maxTurns: 5, used: 2, events: runRows('ws-8', 'term-8', 2) })
    const next = fakeNext()
    const result = await createFleetHookHandlers({ store })['agent.tool.before'](toolEvent(), next)
    expect(result.__pass).toBe(true)
    expect(store.calls.updateUsage).toEqual([{ taskId: 'T-8', usage: { turns: 1 } }])
    expect(store.calls.recordIntervention).toHaveLength(0)
  })

  it('到顶（当前 run 已计满）：拒绝并转人工（needs_you + 审计），不再计数', async () => {
    const store = storeWith({ maxTurns: 5, used: 5, events: runRows('ws-8', 'term-8', 5) })
    const next = fakeNext()
    const result = await createFleetHookHandlers({ store })['agent.tool.before'](toolEvent(), next)
    expect(next).not.toHaveBeenCalled()
    expect(result.deny).toContain('F-302')
    expect(result.deny).toContain('T-8')
    expect(result.deny.length).toBeLessThanOrEqual(500)
    expect(store.calls.updateUsage).toHaveLength(0)
    expect(store.calls.recordIntervention).toEqual([
      {
        taskId: 'T-8',
        kind: 'needs_you',
        detail: { reason: 'turn_limit', turns: 5, maxTurns: 5, tool: 'Bash' }
      }
    ])
    expect(store.calls.appendAudit).toEqual([
      { kind: 'turn_limit_deny', detail: { taskId: 'T-8', turns: 5, maxTurns: 5 } }
    ])
  })

  it('边界：当前 run 计到 maxTurns-1 放行，计到 maxTurns 拒绝', async () => {
    const store = storeWith({
      maxTurns: 3,
      used: 3,
      events: runRows('ws-8', 'term-8', 2)
    })
    expect(
      (await createFleetHookHandlers({ store })['agent.tool.before'](toolEvent(), fakeNext()))
        .__pass
    ).toBe(true)
    const store2 = storeWith({ maxTurns: 3, used: 3, events: runRows('ws-8', 'term-8', 3) })
    const denied = await createFleetHookHandlers({ store: store2 })['agent.tool.before'](
      toolEvent(),
      fakeNext()
    )
    expect(denied.deny).toContain('3')
    const store3 = storeWith({ maxTurns: 3, used: null })
    expect(
      (
        await createFleetHookHandlers({ store: store3 })['agent.tool.before'](
          toolEvent(),
          fakeNext()
        )
      ).__pass
    ).toBe(true)
  })

  // 5020688210：runner-contract 写的是「每轮派发一份回合预算」，而 usage.turns 是任务生命周期累计。
  // 用累计值判上限会让超时续跑后的第一轮、第一次工具调用就被拒（真机：续跑直接卡死在护栏上）。
  it('续跑给新预算：历史累计已满但当前 run 计数 0 → 放行，且报表累计照加', async () => {
    const store = storeWith({
      maxTurns: 5,
      used: 9,
      events: [...runRows('ws-1', 'term-1', 9), ...runRows('ws-8', 'term-8', 0)]
    })
    const next = fakeNext()
    const result = await createFleetHookHandlers({ store })['agent.tool.before'](toolEvent(), next)
    expect(result.__pass).toBe(true)
    expect(next).toHaveBeenCalledTimes(1)
    // updateUsage({turns:1}) 保留：它是任务级用量报表的数据源，与本轮预算是两件事。
    expect(store.calls.updateUsage).toEqual([{ taskId: 'T-8', usage: { turns: 1 } }])
    expect(store.calls.recordIntervention).toHaveLength(0)
    expect(store.calls.appendAudit.filter((e) => e.kind === 'turn_limit_deny')).toHaveLength(0)
  })

  it('多轮续跑每轮独立预算：本轮计到上限才拒，拒绝与审计记的是本轮数', async () => {
    const prior = runRows('ws-1', 'term-1', 5)
    const almost = storeWith({
      maxTurns: 5,
      used: 9,
      events: [...prior, ...runRows('ws-8', 'term-8', 4)]
    })
    expect(
      (await createFleetHookHandlers({ store: almost })['agent.tool.before'](toolEvent(), fakeNext()))
        .__pass
    ).toBe(true)
    const full = storeWith({
      maxTurns: 5,
      used: 9,
      events: [...prior, ...runRows('ws-8', 'term-8', 5)]
    })
    const denied = await createFleetHookHandlers({ store: full })['agent.tool.before'](
      toolEvent(),
      fakeNext()
    )
    expect(denied.deny).toContain('F-302')
    // 本轮只用了 5 次（上一轮的 5 次不许算进来），报表累计 10 不进拒绝理由。
    expect(denied.deny).toContain('计 5 次')
    expect(full.calls.recordIntervention).toEqual([
      {
        taskId: 'T-8',
        kind: 'needs_you',
        detail: { reason: 'turn_limit', turns: 5, maxTurns: 5, tool: 'Bash' }
      }
    ])
    expect(full.calls.appendAudit).toEqual([
      { kind: 'turn_limit_deny', detail: { taskId: 'T-8', turns: 5, maxTurns: 5 } }
    ])
  })

  it('旧数据兼容：launched 无 runId 时按该 launched 之后的 tool_call 计，仍能拦停也不崩', async () => {
    const legacy = [...runRows(null, 'term-8', 4), { kind: 'transition', payload: null, at: 'x' }]
    const store = storeWith({ maxTurns: 5, used: 40, events: legacy })
    expect(
      (await createFleetHookHandlers({ store })['agent.tool.before'](toolEvent(), fakeNext()))
        .__pass
    ).toBe(true)
    const full = storeWith({ maxTurns: 5, used: 40, events: runRows(null, 'term-8', 5) })
    const denied = await createFleetHookHandlers({ store: full })['agent.tool.before'](
      toolEvent(),
      fakeNext()
    )
    expect(denied.deny).toContain('F-302')
    expect(full.calls.appendAudit).toEqual([
      { kind: 'turn_limit_deny', detail: { taskId: 'T-8', turns: 5, maxTurns: 5 } }
    ])
  })

  it('旧数据兼容：run 有 runId 但 tool_call 行没带（列缺失）→ 位置基线照样数到', async () => {
    const events = [
      launchedRow('ws-8', 'term-8'),
      ...Array.from({ length: 5 }, (_, i) => {
        const row = toolCallRow('ws-8', i)
        delete row.runId
        return row
      })
    ]
    const store = storeWith({ maxTurns: 5, used: 5, events })
    const denied = await createFleetHookHandlers({ store })['agent.tool.before'](
      toolEvent(),
      fakeNext()
    )
    expect(denied.deny).toContain('F-302')
  })

  it('旧数据兼容：时间线只有 launched、没有任何 tool_call 行 → 本轮从零开始，放行', async () => {
    const store = storeWith({ maxTurns: 5, used: 12, events: [launchedRow('ws-8', 'term-8')] })
    expect(
      (await createFleetHookHandlers({ store })['agent.tool.before'](toolEvent(), fakeNext()))
        .__pass
    ).toBe(true)
    expect(store.calls.updateUsage).toHaveLength(1)
  })

  it('无 maxTurns：放行且完全不读 usage', async () => {
    const store = storeWith({ maxTurns: null, used: 99 })
    const next = fakeNext()
    await createFleetHookHandlers({ store })['agent.tool.before'](toolEvent(), next)
    expect(next).toHaveBeenCalledTimes(1)
    expect(store.calls.updateUsage).toHaveLength(0)
  })

  it('无头 kind（qoder-cli）：回合由 result num_turns 记账，这里跳过计数；拒绝面仍生效', async () => {
    expect(HEADLESS_AGENT_KINDS).toContain('qoder-cli')
    const store = storeWith({ agentKind: 'qoder-cli', maxTurns: 5, used: 99 })
    const next = fakeNext()
    const result = await createFleetHookHandlers({ store })['agent.tool.before'](toolEvent(), next)
    expect(result.__pass).toBe(true)
    expect(store.calls.updateUsage).toHaveLength(0)
    expect(store.calls.recordIntervention).toHaveLength(0)

    // 但 F-304 禁用面对无头任务同样生效
    const result2 = await createFleetHookHandlers({ store })['agent.tool.before'](
      toolEvent({ input: { command: 'git push --force' } }),
      fakeNext()
    )
    expect(result2.deny).toContain('F-304')
  })

  it('记账失败不影响拒绝；未识别过的终端遇 store 读取失败放行（5020688199）', async () => {
    const store = storeWith({
      maxTurns: 5,
      used: 9,
      events: runRows('ws-8', 'term-8', 5)
    })
    store.recordIntervention = async () => {
      throw new Error('audit down')
    }
    store.appendAudit = async () => {
      throw new Error('audit down')
    }
    const result = await createFleetHookHandlers({ store })['agent.tool.before'](
      toolEvent(),
      fakeNext()
    )
    expect(result.deny).toContain('F-302')

    // 5020688199：store 读取失败时，**没识别过**的终端不再是 fleet 的怀疑对象 → 放行。
    // fail-closed 只保留给已建立 fleet 归属的终端（见下面那个 describe）。
    const boom = fakeStore()
    boom.listTasks = async () => {
      throw new Error('store down')
    }
    const passed = await createFleetHookHandlers({ store: boom })['agent.tool.before'](
      toolEvent(),
      fakeNext()
    )
    expect(passed).toEqual({ __pass: true, event: null })
  })

  it('非对象 payload / 缺 terminal 与 workspace → 放行', async () => {
    const store = storeWith({ maxTurns: 5, used: 9 })
    const hooks = createFleetHookHandlers({ store })
    expect((await hooks['agent.tool.before'](null, fakeNext())).__pass).toBe(true)
    expect((await hooks['agent.tool.before']({ tool: 'Bash' }, fakeNext())).__pass).toBe(true)
  })
})

// 5020688199：manifest 给 agent.tool.before 声明了 onError:'deny'，钩子一抛错宿主就拒掉**所有**
// 工具调用。所以「这次 store 读失败到底该不该拦」必须由 fleet 归属决定，而不是由易失败的查询决定：
// 认过的终端继续 fail-closed，没认过的一律放行，别把用户自己的 agent 一起拖死。
describe('5020688199：store 故障时的 fleet 归属缓存', () => {
  const toolEvent = (overrides = {}) => ({
    agent: 'claude-code',
    workspaceId: 'ws-8',
    terminalId: 'term-8',
    tool: 'Bash',
    input: { command: 'git status' },
    ...overrides
  })
  const wsOnlyEvent = () => ({
    agent: 'claude-code',
    workspaceId: 'ws-8',
    tool: 'Bash',
    input: { command: 'git status' }
  })
  const fleetStore = () =>
    fakeStore({
      tasks: [TUI_TASK],
      eventsByTask: { 'T-8': [launched('T-8', { runId: 'ws-8', paneKey: 'term-8' })] }
    })
  const breakStore = (store) => {
    store.listTasks = async () => {
      throw new Error('store down')
    }
    store.listEvents = async () => {
      throw new Error('store down')
    }
    return store
  }

  it('未知终端 + store 抛错 → 原样 next() 放行，不做任何记账', async () => {
    const store = breakStore(fakeStore())
    const next = fakeNext()
    const out = await createFleetHookHandlers({ store })['agent.tool.before'](toolEvent(), next)
    expect(out).toEqual({ __pass: true, event: null })
    expect(next).toHaveBeenCalledTimes(1)
    expect(store.calls.appendEvent).toHaveLength(0)
    expect(store.calls.appendAudit).toHaveLength(0)
  })

  it('先经正常路径认出该终端，之后 store 故障 → 仍 fail-closed 上抛（onError deny 语义不变）', async () => {
    const store = fleetStore()
    const hooks = createFleetHookHandlers({ store })
    expect((await hooks['agent.tool.before'](toolEvent(), fakeNext())).__pass).toBe(true)
    breakStore(store)
    await expect(hooks['agent.tool.before'](toolEvent(), fakeNext())).rejects.toThrow('store down')
  })

  it('workspaceId 归属同样覆盖：只有 workspaceId 的调用认过之后照样 fail-closed', async () => {
    const store = fleetStore()
    const hooks = createFleetHookHandlers({ store })
    expect((await hooks['agent.tool.before'](wsOnlyEvent(), fakeNext())).__pass).toBe(true)
    breakStore(store)
    await expect(hooks['agent.tool.before'](wsOnlyEvent(), fakeNext())).rejects.toThrow('store down')
  })

  it('agent.prompt.before 精确命中登记的终端，在 store 故障时也算 fleet 归属', async () => {
    const prompt = '把登录页的跳转修好'
    const store = fakeStore({
      tasks: [{ id: 'T-20', status: 'queued', prompt, agentKind: 'claude-code' }]
    })
    const hooks = createFleetHookHandlers({ store })
    const out = await hooks['agent.prompt.before'](
      { agent: 'claude-code', terminalId: 'term-20', inputKind: 'launch', prompt },
      fakeNext()
    )
    expect(out.event.prompt).toContain('【fleet 收尾】')
    breakStore(store)
    await expect(
      hooks['agent.tool.before'](
        { agent: 'claude-code', terminalId: 'term-20', tool: 'Bash', input: { command: 'ls' } },
        fakeNext()
      )
    ).rejects.toThrow('store down')
  })

  it('prompt 钩子对不上 fleet 任务时不登记归属（非 fleet 终端故障仍放行）', async () => {
    const store = fakeStore({
      tasks: [{ id: 'T-21', status: 'queued', prompt: '修好登录页', agentKind: 'claude-code' }]
    })
    const hooks = createFleetHookHandlers({ store })
    await hooks['agent.prompt.before'](
      { agent: 'claude-code', terminalId: 'term-21', inputKind: 'driving', prompt: '随便一句' },
      fakeNext()
    )
    breakStore(store)
    const out = await hooks['agent.tool.before'](
      { agent: 'claude-code', terminalId: 'term-21', tool: 'Bash', input: { command: 'ls' } },
      fakeNext()
    )
    expect(out).toEqual({ __pass: true, event: null })
  })

  it('归属缓存有界：超过上限淘汰最旧，不会无限增长', async () => {
    const COUNT = 300
    const tasks = []
    for (let i = 0; i < COUNT; i += 1) {
      tasks.push({ id: `T-${i}`, status: 'queued', prompt: `简报 ${i}`, agentKind: 'claude-code' })
    }
    const store = fakeStore({ tasks })
    const hooks = createFleetHookHandlers({ store })
    for (let i = 0; i < COUNT; i += 1) {
      await hooks['agent.prompt.before'](
        { agent: 'claude-code', terminalId: `term-${i}`, inputKind: 'launch', prompt: `简报 ${i}` },
        fakeNext()
      )
    }
    breakStore(store)
    // 最旧的那批已被淘汰 → 按「未知终端」放行；最新一批仍按 fleet fail-closed。
    const evicted = await hooks['agent.tool.before'](
      { agent: 'claude-code', terminalId: 'term-0', tool: 'Bash', input: { command: 'ls' } },
      fakeNext()
    )
    expect(evicted).toEqual({ __pass: true, event: null })
    await expect(
      hooks['agent.tool.before'](
        {
          agent: 'claude-code',
          terminalId: `term-${COUNT - 1}`,
          tool: 'Bash',
          input: { command: 'ls' }
        },
        fakeNext()
      )
    ).rejects.toThrow('store down')
  })
})

describe('F-601：agent.tool.before 的 tool_call 事件归一化', () => {
  const event = (overrides = {}) => ({
    agent: 'claude-code',
    workspaceId: 'ws-8',
    terminalId: 'term-8',
    tool: 'Read',
    input: { file_path: 'a.ts' },
    ...overrides
  })

  const env = ({ agentKind = 'claude-code', maxTurns = null, rowRunId = 'ws-8' } = {}) => {
    const store = fakeStore({
      tasks: [{ ...TUI_TASK, agentKind, maxTurns }],
      eventsByTask: {
        'T-8': [{ ...launched('T-8', { runId: 'ws-8', paneKey: 'term-8' }), runId: rowRunId }]
      }
    })
    return { store, hooks: createFleetHookHandlers({ store }) }
  }

  it('TUI 任务：放行前写一条 tool_call，payload 是工具名，runId 归属该 launched 的 run', async () => {
    const { store, hooks } = env()
    expect((await hooks['agent.tool.before'](event(), fakeNext())).__pass).toBe(true)
    expect(store.calls.appendEvent).toEqual([
      { taskId: 'T-8', kind: 'tool_call', payload: { tool: 'Read' }, opts: { runId: 'ws-8' } }
    ])
  })

  it('没设 maxTurns 也记（护栏与事件归一化互不依赖）；行上没有 runId 时退到 payload.runId', async () => {
    const { store, hooks } = env({ maxTurns: null, rowRunId: undefined })
    await hooks['agent.tool.before'](event({ tool: 'Bash', input: { command: 'ls' } }), fakeNext())
    expect(store.calls.appendEvent[0].opts).toEqual({ runId: 'ws-8' })
    expect(store.calls.updateUsage).toHaveLength(0)
  })

  it('无头 kind 不写（stream-json 通道才是它的事件源，双写会重复入账）', async () => {
    const { store, hooks } = env({ agentKind: HEADLESS_AGENT_KINDS[0] })
    expect((await hooks['agent.tool.before'](event(), fakeNext())).__pass).toBe(true)
    expect(store.calls.appendEvent).toHaveLength(0)
  })

  it('对不上 fleet 任务的调用（用户自己的 agent）：一个字节都不写', async () => {
    const { store, hooks } = env()
    const next = fakeNext()
    expect(
      (await hooks['agent.tool.before'](event({ terminalId: 'term-user' }), next)).__pass
    ).toBe(true)
    expect(store.calls.appendEvent).toHaveLength(0)
  })

  it('被 F-304 拒绝的调用：tool_call 照记（拦下也是发生过的事件），并补一条 tool_deny 审计', async () => {
    const { store, hooks } = env()
    const denied = await hooks['agent.tool.before'](
      event({ tool: 'Bash', input: { command: 'git push --force origin main' } }),
      fakeNext()
    )
    expect(denied.deny).toContain('F-304')
    expect(store.calls.appendEvent.map((c) => c.kind)).toEqual(['tool_call'])
    expect(store.calls.appendAudit).toEqual([
      {
        kind: 'tool_deny',
        detail: { taskId: 'T-8', tool: 'Bash', pattern: DEFAULT_TOOL_DENY_PATTERNS[0] }
      }
    ])
  })

  it('appendEvent 抛错不改变护栏决策（记账尽力而为，onError:deny 由链本身兜）', async () => {
    const { store, hooks } = env()
    store.appendEvent = async () => {
      throw new Error('db busy')
    }
    expect((await hooks['agent.tool.before'](event(), fakeNext())).__pass).toBe(true)
    const toLimit = env({ maxTurns: 1 })
    toLimit.store.getUsage = async () => ({ turns: 1, tokens: 0 })
    const denied = await toLimit.hooks['agent.tool.before'](
      event({ tool: 'Bash', input: { command: 'git reset --hard' } }),
      fakeNext()
    )
    expect(denied.deny).toContain('F-304')
  })
})

describe('WP3.2：agent.prompt.before 收尾指令', () => {
  const MARKER = '【fleet 收尾】'
  const P = '把登录页的跳转修好'
  const env = ({ status = 'queued', prompt = P, extra = {} } = {}) => {
    const store = fakeStore({
      tasks: [{ id: 'T-9', status, prompt, agentKind: 'qoder', projectId: 'p1', ...extra }],
      eventsByTask: {}
    })
    return { store, hooks: createFleetHookHandlers({ store }) }
  }
  const ev = (overrides = {}) => ({
    agent: 'qoder',
    terminalId: 'term-9',
    inputKind: 'launch',
    prompt: P,
    ...overrides
  })

  it('launch + 命中任务：追加收尾指令（原文一字不动地留在前缀），并留 prompt.wrap_up 审计', async () => {
    const { store, hooks } = env()
    const out = await hooks['agent.prompt.before'](ev(), fakeNext())
    expect(out.__pass).toBe(true)
    expect(out.event.prompt.startsWith(P)).toBe(true)
    expect(out.event.prompt).toContain(MARKER)
    expect(out.event.prompt).toContain('不要 push')
    expect(out.event).toMatchObject({ agent: 'qoder', terminalId: 'term-9', inputKind: 'launch' })
    expect(store.calls.appendAudit).toEqual([
      {
        kind: 'prompt.wrap_up',
        detail: {
          taskId: 'T-9',
          promptLength: P.length,
          rawLength: P.length,
          sentLength: P.length + FLEET_WRAP_UP_DIRECTIVE.length,
          inputKind: 'launch'
        }
      }
    ])
  })

  // 5020688188：旧判据 `prompt.startsWith(own)` 让短提示词变成通配符——任务「Fix」会把用户的
  // 「Fix logging」认成 fleet 首轮。派发路径本身已由调度器拼好收尾指令（fleet-scheduler
  // withDispatchWrapUp），钩子只是兜底，兜底必须只认已注册派发的原文。
  it('任意前缀不算 fleet 派发：任务「Fix」不命中「Fix logging」，原样放行', async () => {
    const { store, hooks } = env({ prompt: 'Fix' })
    const out = await hooks['agent.prompt.before'](
      ev({ inputKind: 'driving', prompt: 'Fix logging' }),
      fakeNext()
    )
    expect(out).toEqual({ __pass: true, event: null })
    expect(store.calls.appendAudit).toHaveLength(0)
  })

  it('只有精确等于任务提示词才追加；前缀超集/后缀变体一律原样放行', async () => {
    const { store, hooks } = env()
    for (const prompt of [`${P}，另外补一条测试`, P.slice(0, 3), `${P} ！`, `请 ${P}`]) {
      const out = await hooks['agent.prompt.before'](
        ev({ inputKind: 'driving', prompt }),
        fakeNext()
      )
      expect(out, prompt).toEqual({ __pass: true, event: null })
    }
    expect(store.calls.appendAudit).toHaveLength(0)
    // 精确命中仍然注入并审计（修复不许把兜底通道一起关掉）
    const hit = await hooks['agent.prompt.before'](ev(), fakeNext())
    expect(hit.event.prompt).toContain(MARKER)
    expect(store.calls.appendAudit).toHaveLength(1)
  })

  it('多条精确命中取 updatedAt 最新的一条', async () => {
    const store = fakeStore({
      tasks: [
        { id: 'T-old', status: 'queued', prompt: P, updatedAt: '2026-12-01T00:00:00.000Z' },
        { id: 'T-new', status: 'running', prompt: P, updatedAt: '2026-12-08T00:00:00.000Z' },
        { id: 'T-mid', status: 'queued', prompt: P, updatedAt: '2026-12-05T00:00:00.000Z' }
      ]
    })
    const hooks = createFleetHookHandlers({ store })
    const out = await hooks['agent.prompt.before'](ev(), fakeNext())
    expect(out.event.prompt).toContain(MARKER)
    expect(store.calls.appendAudit).toEqual([
      {
        kind: 'prompt.wrap_up',
        detail: {
          taskId: 'T-new',
          promptLength: P.length,
          rawLength: P.length,
          sentLength: P.length + FLEET_WRAP_UP_DIRECTIVE.length,
          inputKind: 'launch'
        }
      }
    ])
  })

  it('driving / orchestration 命中任务同样追加（实机：fleet 的 terminal.sendText 落 driving）', async () => {
    for (const inputKind of ['driving', 'orchestration']) {
      const { store, hooks } = env()
      const out = await hooks['agent.prompt.before'](ev({ inputKind }), fakeNext())
      expect(out.event.prompt).toContain(MARKER)
      expect(store.calls.appendAudit).toEqual([
        {
          kind: 'prompt.wrap_up',
          detail: {
            taskId: 'T-9',
            promptLength: P.length,
            rawLength: P.length,
            sentLength: P.length + FLEET_WRAP_UP_DIRECTIVE.length,
            inputKind
          }
        }
      ])
    }
  })

  it('对不上 fleet 任务的提示词原样放行（driving 通道里的人工/其它文本不动）', async () => {
    const { store, hooks } = env()
    const out = await hooks['agent.prompt.before'](
      ev({ inputKind: 'driving', prompt: '帮我看看午饭吃什么' }),
      fakeNext()
    )
    expect(out).toEqual({ __pass: true, event: null })
    expect(store.calls.appendAudit).toHaveLength(0)
  })

  it('已结束（review/done）的任务不再被改写', async () => {
    const { store, hooks } = env({ status: 'needs_review' })
    const out = await hooks['agent.prompt.before'](ev({ inputKind: 'driving' }), fakeNext())
    expect(out).toEqual({ __pass: true, event: null })
    expect(store.calls.appendAudit).toHaveLength(0)
  })

  it('已带标记不重复追加（钩子对同一次启动重跑也幂等）', async () => {
    const { store, hooks } = env({ prompt: `${P}\n\n${MARKER}收尾要求：…` })
    const out = await hooks['agent.prompt.before'](
      ev({ prompt: `${P}\n\n${MARKER}收尾要求：…` }),
      fakeNext()
    )
    expect(out).toEqual({ __pass: true, event: null })
    expect(store.calls.appendAudit).toHaveLength(0)
  })

  it('尺寸护栏：超 32KB 原样放行，不写 prompt.wrap_up，也不写 prompt.wrap_up_skipped', async () => {
    const huge = '长'.repeat(WRAP_UP_PROMPT_MAX_LENGTH)
    const { store, hooks } = env({ prompt: huge })
    const out = await hooks['agent.prompt.before'](ev({ prompt: huge }), fakeNext())
    expect(out).toEqual({ __pass: true, event: null })
    expect(store.calls.appendAudit).toHaveLength(0)
  })

  it('空提示词不注入：放行且不写审计', async () => {
    const { store, hooks } = env({ prompt: '' })
    const out = await hooks['agent.prompt.before'](ev({ prompt: '' }), fakeNext())
    expect(out).toEqual({ __pass: true, event: null })
    expect(store.calls.appendAudit).toHaveLength(0)
  })

  it('对不上任务、或任务已收口（done / failed）：一律不动', async () => {
    const foreign = env()
    expect(
      await foreign.hooks['agent.prompt.before'](ev({ prompt: '用户自己的提示词' }), fakeNext())
    ).toEqual({ __pass: true, event: null })
    expect(foreign.store.calls.appendAudit).toHaveLength(0)
    for (const status of ['done', 'failed', 'wait_review', 'pending_approval']) {
      const { store, hooks } = env({ status })
      expect(await hooks['agent.prompt.before'](ev(), fakeNext())).toEqual({
        __pass: true,
        event: null
      })
      expect(store.calls.appendAudit).toHaveLength(0)
    }
  })

  it('脏事件与缺依赖不炸：null / 非对象 / 无 prompt / 没有 store 都放行', async () => {
    const { hooks } = env()
    expect(await hooks['agent.prompt.before'](null, fakeNext())).toEqual({
      __pass: true,
      event: null
    })
    expect(await hooks['agent.prompt.before']('nope', fakeNext())).toEqual({
      __pass: true,
      event: null
    })
    expect(
      await hooks['agent.prompt.before'](
        { agent: 'qoder', terminalId: 't', inputKind: 'launch' },
        fakeNext()
      )
    ).toEqual({ __pass: true, event: null })
    const bare = createFleetHookHandlers({})['agent.prompt.before']
    expect(await bare(ev(), fakeNext())).toEqual({ __pass: true, event: null })
  })
})
