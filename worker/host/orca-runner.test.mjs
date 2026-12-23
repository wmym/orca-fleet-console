// worker/host/orca-runner.mjs 回归测试：launch 的参数映射（worktree 名/base/agent 别名/prompt），
// resume 从时间线定位 workspaceId/sessionId 与答复注入，cancel 定位终端。host 用 fake（orca-host 形状）。

import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { createOrcaHost } from './orca-host.mjs'
import {
  applyFleetWrapUp,
  buildHeadlessCommand,
  classifyDispatchFailure,
  classifyHeadlessEvent,
  collectLaunchedPaneKeys,
  collectLaunchedWorkspaceIds,
  createOrcaRunner as createOrcaRunnerRealFs,
  DEFAULT_HEADLESS_MAX_TURNS,
  DEFAULT_HEADLESS_MODEL,
  detectShellDialect,
  DISPATCH_FAILURE_WINDOW_MS,
  DISPATCH_PROMPT_ATTACHMENT_FLAG,
  dispatchPointerText,
  EMPTY_SPIN_TICK_THRESHOLD,
  enforceSessionAnchor,
  extractLastHeadlessResult,
  FLEET_DISPATCH_DIR_NAME,
  fleetDispatchPromptPath,
  hasHeadlessEventLine,
  headlessModelArg,
  headlessProjectKey,
  headlessTranscriptPath,
  headlessPermissionFlags,
  HEADLESS_PERMISSION_MODES,
  HEADLESS_PERMISSION_MODE_DEFAULT,
  HEADLESS_PRINT_FLAGS,
  HEADLESS_MODEL_MAX_LENGTH,
  HEADLESS_RESUME_FLAG,
  HEADLESS_SESSION_ID_MAX_LENGTH,
  headlessResumeArg,
  HOST_TERMINAL_COMMAND_MAX,
  HOST_WORKSPACE_PROMPT_MAX,
  isHeadlessAgentKind,
  isHeadlessResultError,
  isSafeHeadlessModel,
  isSafeHeadlessSessionId,
  judgeHeadlessResultTail,
  judgeObservedSession,
  parseHeadlessTerminalLines,
  planHeadlessDispatchPrompt,
  planWorkspacePromptDispatch,
  parsePrimaryWorktree,
  probeHeadlessTranscript,
  probeHeadlessTranscriptGrowth,
  quoteHeadlessArg,
  readForkHead,
  removeDispatchPromptFile,
  RESUME_TRANSCRIPT_AUDIT_KIND,
  resolveHeadlessMaxTurns,
  resolveProjectMainline,
  RunnerUsageUnsupportedError,
  SESSION_DISPLACED_AUDIT_KIND,
  SESSION_LOST_AUDIT_KIND,
  TERMINAL_GONE_TICK_THRESHOLD,
  TERMINAL_READ_FAILURE_AUDIT_KIND,
  TERMINAL_READ_UNREACHABLE_AUDIT_KIND,
  WRAP_UP_PROMPT_MAX_LENGTH,
  WORKSPACE_PROMPT_MIN_KEEP_RATIO,
  writeDispatchPromptFile
} from './orca-runner.mjs'
// WP3.2 收尾指令的两个常量单点定义在 hooks 侧，runner 的注入必须拼同一份文本。
import { FLEET_WRAP_UP_DIRECTIVE, FLEET_WRAP_UP_MARKER } from '../hooks/fleet-hooks.mjs'
// code 字面量单点定义在 usage.mjs（host 层与调度层共用，互不 import）。
import { RUNNER_USAGE_UNSUPPORTED, computeUsageCredit } from './usage.mjs'
import { EMPTY_SPIN_MTIME_GRACE_MS } from './spin-gate.mjs'
// D72：审计事件名与通道常量都从 worktree-deps 取，测试不写第二份字面量。
import {
  DEP_CHANNEL_AUDIT_KIND,
  DEP_LINK_REL,
  DEP_PROBE_PACKAGE_FILE,
  DEP_PROBE_PACKAGE
} from './worktree-deps.mjs'

/**
 * D72：launch 现在会真的建依赖通道（生产默认 fs = node:fs/promises）。本文件里 workspace.list 桩
 * 用的是**真机形状**的路径，其中 'C:\Users\Admin\orca\workspaces\DeepTutor\agent-T-9' 在本机是真实
 * 存在的目录——照默认跑，单测就会在别人那棵树上留下一个 junction。所以整文件统一换成「什么都打不开」
 * 的惰性 fs：通道结论恒是 skipped/worktree_unreachable（可预期），真建链的行为由
 * worktree-deps.test.mjs 逐条钉，需要成功形状的 launch 用例自己显式传 depFs。
 */
const INERT_DEP_FS = {
  stat: async () => {
    throw Object.assign(new Error('ENOENT: inert test fs, nothing is reachable here'), {
      code: 'ENOENT'
    })
  },
  lstat: async () => {
    throw Object.assign(new Error('ENOENT: inert test fs'), { code: 'ENOENT' })
  },
  symlink: async () => {
    throw new Error('inert test fs 不允许建链（成功形状请显式注入 depFs）')
  }
}

const createOrcaRunner = (host, opts = {}) =>
  createOrcaRunnerRealFs(host, { depFs: INERT_DEP_FS, ...opts })

/** POSIX 才有属主/位掩码语义；Windows 上 st.mode 恒是 0o40777 一类，实现与测试同一道闸。 */
const POSIX_MODE = typeof process.getuid === 'function'

/**
 * 5.1：本机能否创建符号链接（Windows 非开发者模式/无权限会 EPERM）。真实链接负例的前提探测——
 * 建不了就跳过那两条，fs 注入的负例不受影响，始终会跑。
 */
const CAN_SYMLINK = await (async () => {
  const probe = await mkdtemp(join(tmpdir(), 'fleet-symlink-probe-'))
  try {
    await writeFile(join(probe, 'target.txt'), 'x')
    await symlink(join(probe, 'target.txt'), join(probe, 'link.txt'))
    return true
  } catch {
    return false
  } finally {
    await rm(probe, { recursive: true, force: true })
  }
})()

/** 回查不到 worktreePath 时的依赖结论（D72：launch 的两个底座出口恒带这两个键）。 */
const NO_PATH_DEPS = {
  depsReady: false,
  depChannel: {
    state: 'skipped',
    via: null,
    linkPath: null,
    target: null,
    reason: 'worktree_path_missing'
  }
}

/** @param {{ workspaceCreate?: object, agentResume?: object, terminalClose?: object }} [calls] */
function fakeHost(calls = {}) {
  return {
    has: () => true,
    workspace: {
      create: vi.fn(
        async () => calls.workspaceCreate ?? { workspaceId: 'identity:w9', terminalId: 'term-9' }
      ),
      list: vi.fn()
    },
    agent: {
      resume: vi.fn(async () => calls.agentResume ?? { terminalId: 'term-10', started: true }),
      list: vi.fn(),
      listSessions: vi.fn(async () => ({ sessions: [], truncated: false }))
    },
    terminal: {
      close: vi.fn(async () => ({ closed: true })),
      sendText: vi.fn(async () => ({ accepted: true })),
      read: vi.fn(),
      create: vi.fn()
    },
    notifications: { show: vi.fn() }
  }
}

function fakeStore(eventsByTask = {}, tasks = []) {
  const audits = []
  return {
    /** 测试读审计落痕用（launch 的 prompt.truncated 等）。 */
    __audits: () => [...audits],
    async appendAudit(kind, detail) {
      audits.push({ kind, detail })
    },
    async listEvents(taskId) {
      return eventsByTask[taskId] ?? []
    },
    // pollEvents / pollUsage 用：按 status 过滤（对齐 fleet-store 契约的数组 status）。
    async listTasks(filter = {}) {
      if (filter?.status === undefined) return tasks
      const wanted = Array.isArray(filter.status) ? filter.status : [filter.status]
      return tasks.filter((task) => wanted.includes(task.status))
    }
  }
}

const TASK = {
  id: 'T-9',
  title: '重构 login',
  prompt: '把登录页重构掉',
  projectId: 'orca-proj-1',
  status: 'queued',
  agentKind: 'claude-code',
  base: 'main',
  branch: null,
  worktreeName: 'agent-T-9',
  timeoutSec: 1800
}

describe('createOrcaRunner.launch', () => {
  it('映射 workspace.create：projectId/name/baseBranch/agent 别名/prompt/setup/open', async () => {
    const host = fakeHost()
    const runner = createOrcaRunner(host, { store: fakeStore() })
    const handle = await runner.launch(TASK)
    // D72：launch 恒带依赖结论。这里 workspace.list 没桩 ⇒ 没有 worktreePath，通道无从建起。
    expect(handle).toEqual({ runId: 'identity:w9', paneKey: 'term-9', ...NO_PATH_DEPS })
    expect(host.workspace.create).toHaveBeenCalledWith({
      projectId: 'orca-proj-1',
      name: 'agent-T-9',
      baseBranch: 'main',
      agent: 'claude',
      // WP3.2：TUI 底座的 prompt 在发送时刻带上收尾指令（原文完整作前缀，见下方注入用例）
      prompt: expect.stringContaining(FLEET_WRAP_UP_MARKER),
      setup: 'skip',
      open: false
    })
  })

  it('workspace.list 回查真实 worktree 元数据：branch/worktreeName/worktreePath 附在返回值上（真机形状：fleet-agent/agent-T-*）', async () => {
    const host = fakeHost()
    host.workspace.list = vi.fn(async () => ({
      workspaces: [
        {
          id: 'identity:wt2:local:b24e974b',
          kind: 'folder',
          name: '别的 workspace',
          path: 'C:/nowhere',
          branch: 'main',
          hostId: 'local'
        },
        {
          id: 'identity:w9',
          kind: 'worktree',
          name: 'agent-T-9',
          projectId: 'orca-proj-1',
          path: 'C:\\Users\\Admin\\orca\\workspaces\\DeepTutor\\agent-T-9',
          branch: 'fleet-agent/agent-T-9',
          hostId: 'local'
        }
      ],
      truncated: false
    }))
    const runner = createOrcaRunner(host, { store: fakeStore() })
    const handle = await runner.launch(TASK)
    expect(handle).toEqual({
      runId: 'identity:w9',
      paneKey: 'term-9',
      branch: 'fleet-agent/agent-T-9',
      worktreeName: 'agent-T-9',
      worktreePath: 'C:\\Users\\Admin\\orca\\workspaces\\DeepTutor\\agent-T-9',
      // D72：假路径在真实 fs 上打不开 ⇒ 结论是「无依赖工作树」，而不是崩在派发链里。
      depsReady: false,
      depChannel: expect.objectContaining({ state: 'skipped', reason: 'worktree_unreachable' })
    })
    // 回查不带 includeStatus（旧宿主兼容）
    expect(host.workspace.list).toHaveBeenCalledWith({})
  })

  it('row 带 head → 返回值附 head（D69 后只作 diff 起点与基线对照，不再是 base 来源；空白要 trim）', async () => {
    const host = fakeHost()
    host.workspace.list = vi.fn(async () => ({
      workspaces: [
        {
          id: 'identity:w9',
          kind: 'worktree',
          name: 'agent-T-9',
          path: 'C:\\wt\\agent-T-9',
          branch: 'fleet-agent/agent-T-9',
          head: '  4dc9557c1e2b  '
        }
      ],
      truncated: false
    }))
    const runner = createOrcaRunner(host, { store: fakeStore() })
    // base 缺省（真机 T-117 的形状）：head 照带供对照，但行里没有 projectId 可解析主线 →
    // baseResolution 如实报 no_candidate，调度器据此走降级，绝不把 head 当基线。
    const handle = await runner.launch({ ...TASK, base: null })
    expect(handle).toEqual({
      runId: 'identity:w9',
      paneKey: 'term-9',
      branch: 'fleet-agent/agent-T-9',
      worktreeName: 'agent-T-9',
      worktreePath: 'C:\\wt\\agent-T-9',
      head: '4dc9557c1e2b',
      baseResolution: { ref: null, sha: null, reason: 'no_candidate' },
      depsReady: false,
      depChannel: expect.objectContaining({ state: 'skipped', reason: 'worktree_unreachable' })
    })
  })

  it('row 没有 head / 脏值 → 返回值不带 head 键（undefined，不是空串），launch 不受影响', async () => {
    const hostBlank = fakeHost()
    hostBlank.workspace.list = vi.fn(async () => ({
      workspaces: [
        { id: 'identity:w9', name: 'agent-T-9', branch: 'fleet-agent/agent-T-9', head: '   ' }
      ],
      truncated: false
    }))
    const h1 = await createOrcaRunner(hostBlank, { store: fakeStore() }).launch(TASK)
    expect('head' in h1).toBe(false)
    expect(h1.head).toBeUndefined()
    expect(h1.branch).toBe('fleet-agent/agent-T-9') // 其余字段照常

    const hostJunk = fakeHost()
    hostJunk.workspace.list = vi.fn(async () => ({
      workspaces: [
        { id: 'identity:w9', head: 42 },
        { id: 'identity:other', head: 'nope' }
      ],
      truncated: false
    }))
    const h2 = await createOrcaRunner(hostJunk, { store: fakeStore() }).launch(TASK)
    expect('head' in h2).toBe(false)
  })

  it('list 里没有该 workspaceId / list 抛错 → 不带 meta 返回，launch 不失败', async () => {
    const hostEmpty = fakeHost()
    hostEmpty.workspace.list = vi.fn(async () => ({ workspaces: [], truncated: false }))
    const r1 = createOrcaRunner(hostEmpty, { store: fakeStore() })
    await expect(r1.launch(TASK)).resolves.toEqual({
      runId: 'identity:w9',
      paneKey: 'term-9',
      ...NO_PATH_DEPS
    })

    const hostBoom = fakeHost()
    hostBoom.workspace.list = vi.fn(async () => {
      throw new Error('host 挂了')
    })
    const r2 = createOrcaRunner(hostBoom, { store: fakeStore() })
    await expect(r2.launch(TASK)).resolves.toEqual({
      runId: 'identity:w9',
      paneKey: 'term-9',
      ...NO_PATH_DEPS
    })
  })

  it('worktreeName 缺省时用 agent-<taskId>；base 为 null 时不传 baseBranch', async () => {
    const host = fakeHost()
    const runner = createOrcaRunner(host, { store: fakeStore() })
    await runner.launch({ ...TASK, worktreeName: null, base: null, agentKind: 'codex' })
    const params = host.workspace.create.mock.calls[0][0]
    expect(params.name).toBe('agent-T-9')
    expect('baseBranch' in params).toBe(false)
    expect(params.agent).toBe('codex')
  })

  it('agentKind 为已知 TUI 名时原样透传，不走别名表', async () => {
    const host = fakeHost()
    const runner = createOrcaRunner(host, { store: fakeStore() })
    await runner.launch({ ...TASK, agentKind: 'codex' })
    expect(host.workspace.create.mock.calls[0][0].agent).toBe('codex')
  })

  it('qoder / qoder-cn 原生透传为 orca TUI agent（orca 目录 tui-agent-config.ts:159-170，不走 claude 别名）', async () => {
    const host = fakeHost()
    const runner = createOrcaRunner(host, { store: fakeStore() })
    await runner.launch({ ...TASK, agentKind: 'qoder' })
    expect(host.workspace.create.mock.calls[0][0].agent).toBe('qoder')
    await runner.launch({ ...TASK, agentKind: 'qoder-cn' })
    expect(host.workspace.create.mock.calls[1][0].agent).toBe('qoder-cn')
  })

  it('agentKind 为 null/undefined 时默认 qoder（fleet.createTask 的默认智能体）', async () => {
    const host = fakeHost()
    const runner = createOrcaRunner(host, { store: fakeStore() })
    await runner.launch({ ...TASK, agentKind: undefined })
    expect(host.workspace.create.mock.calls[0][0].agent).toBe('qoder')
    await runner.launch({ ...TASK, agentKind: null })
    expect(host.workspace.create.mock.calls[1][0].agent).toBe('qoder')
  })

  it('任务缺 projectId 时抛清晰错误，不触碰 host', async () => {
    const host = fakeHost()
    const runner = createOrcaRunner(host, { store: fakeStore() })
    await expect(runner.launch({ ...TASK, projectId: undefined })).rejects.toThrow(/projectId/)
    expect(host.workspace.create).not.toHaveBeenCalled()
  })
})

describe('createOrcaRunner.resume / cancel', () => {
  /** 底座 A 的时间线替身：launched 带 runId/paneKey/sessionId（paneKey 可省，测兜底）。 */
  const tuiLaunch = (payload = {}) => ({
    'T-9': [
      {
        id: 2,
        taskId: 'T-9',
        kind: 'launched',
        payload: { runId: 'identity:w9', paneKey: 'term-9', sessionId: 'sess-77', ...payload }
      }
    ]
  })

  it('时间线有 sessionId：agent.resume 用 workspaceId/agent/sessionId；answer 发往 resume 新开的终端（5.2）', async () => {
    const host = fakeHost()
    const store = fakeStore({
      'T-9': [
        {
          id: 1,
          taskId: 'T-9',
          kind: 'transition',
          payload: { from: 'queued', to: 'running' },
          at: '2026-01-01T00:00:00Z'
        },
        ...tuiLaunch()['T-9']
      ]
    })
    const runner = createOrcaRunner(host, { store })
    const handle = await runner.resume(TASK, { answer: '按方案 B 继续' })
    expect(handle).toEqual({ runId: 'identity:w9', paneKey: 'term-10' })
    expect(host.agent.resume).toHaveBeenCalledWith({
      workspaceId: 'identity:w9',
      agent: 'claude',
      sessionId: 'sess-77'
    })
    // 5.2：agent.resume 返回 terminalId 时答复必须发给那个终端——发往旧 paneKey 就是把文本投给
    // 已经没有会话的壳（真机形状：resume 开新终端，旧终端停在提示符）。
    expect(host.terminal.sendText).toHaveBeenCalledWith({
      terminalId: 'term-10',
      text: '按方案 B 继续',
      enter: true
    })
  })

  it('5.2 文本来源与无头一致：task.text 单独给出也注入（调度器 resumeClaimed 只带 task.text）', async () => {
    const host = fakeHost()
    const runner = createOrcaRunner(host, { store: fakeStore(tuiLaunch()) })
    const handle = await runner.resume({ ...TASK, text: 'app.py 里没有 greet' }, {})
    expect(host.terminal.sendText).toHaveBeenCalledWith({
      terminalId: 'term-10',
      text: 'app.py 里没有 greet',
      enter: true
    })
    expect(handle).toEqual({ runId: 'identity:w9', paneKey: 'term-10' })
  })

  it('5.2 task.text 优先于 opts.answer（与无头 `task.text ?? opts.answer` 同一取值顺序）', async () => {
    const host = fakeHost()
    const runner = createOrcaRunner(host, { store: fakeStore(tuiLaunch()) })
    await runner.resume({ ...TASK, text: '队列里的答复' }, { answer: '调用方另给的文本' })
    expect(host.terminal.sendText.mock.calls[0][0].text).toBe('队列里的答复')
  })

  it('5.2 resume 不返回 terminalId：sendText 与返回 paneKey 都回落旧 payload.paneKey（同源）', async () => {
    const host = fakeHost({ agentResume: { started: true } })
    const runner = createOrcaRunner(host, { store: fakeStore(tuiLaunch()) })
    const handle = await runner.resume(TASK, { answer: '继续' })
    expect(host.terminal.sendText).toHaveBeenCalledWith({
      terminalId: 'term-9',
      text: '继续',
      enter: true
    })
    expect(handle).toEqual({ runId: 'identity:w9', paneKey: 'term-9' })
  })

  it('5.2 没有文本就不投；空白 text 按无文本处理（trim 口径同无头）；无终端可投时不投也不崩', async () => {
    const host = fakeHost()
    const runner = createOrcaRunner(host, { store: fakeStore(tuiLaunch()) })
    await runner.resume(TASK, {})
    expect(host.terminal.sendText).not.toHaveBeenCalled()
    await runner.resume({ ...TASK, text: '   ' }, { answer: '' })
    expect(host.terminal.sendText).not.toHaveBeenCalled()

    // launched 没记 paneKey 且 resume 也没给终端：没有可确认的投递目标就不发（发给 undefined = 宿主报错）。
    const noPaneHost = fakeHost({ agentResume: { started: true } })
    const noPane = createOrcaRunner(noPaneHost, {
      store: fakeStore({ 'T-9': [{ kind: 'launched', payload: { runId: 'w9', sessionId: 's' } }] })
    })
    expect(await noPane.resume(TASK, { answer: 'x' })).toEqual({ runId: 'w9', paneKey: undefined })
    expect(noPaneHost.terminal.sendText).not.toHaveBeenCalled()
  })

  it('resume 的 agent 参数同样按 agentKind 解析：qoder / qoder-cn 透传不映射', async () => {
    const host = fakeHost()
    const store = fakeStore({
      'T-9': [
        {
          id: 1,
          taskId: 'T-9',
          kind: 'launched',
          payload: { runId: 'identity:w9', paneKey: 'term-9', sessionId: 'sess-77' },
          at: '2026-01-01T00:00:00Z'
        }
      ]
    })
    const runner = createOrcaRunner(host, { store })
    await runner.resume({ ...TASK, agentKind: 'qoder' }, {})
    expect(host.agent.resume.mock.calls[0][0].agent).toBe('qoder')
    await runner.resume({ ...TASK, agentKind: 'qoder-cn' }, {})
    expect(host.agent.resume.mock.calls[1][0].agent).toBe('qoder-cn')
    await runner.resume({ ...TASK, agentKind: 'claude-code' }, {})
    expect(host.agent.resume.mock.calls[2][0].agent).toBe('claude')
  })

  it('时间线没有 launched 记录或没有 sessionId 时抛清晰错误', async () => {
    const runner = createOrcaRunner(fakeHost(), { store: fakeStore({ 'T-9': [] }) })
    await expect(runner.resume(TASK)).rejects.toThrow(/launched/)
    const runner2 = createOrcaRunner(fakeHost(), {
      store: fakeStore({
        'T-9': [
          {
            id: 1,
            taskId: 'T-9',
            kind: 'launched',
            payload: { runId: 'w9', paneKey: 't9' },
            at: '2026-01-01T00:00:00Z'
          }
        ]
      })
    })
    await expect(runner2.resume(TASK)).rejects.toThrow(/sessionId/)
  })

  it('cancel 用时间线 paneKey 调 terminal.close；没有记录时抛错', async () => {
    const host = fakeHost()
    const runner = createOrcaRunner(host, {
      store: fakeStore({
        'T-9': [
          {
            id: 1,
            taskId: 'T-9',
            kind: 'launched',
            payload: { runId: 'identity:w9', paneKey: 'term-9' },
            at: '2026-01-01T00:00:00Z'
          }
        ]
      })
    })
    await runner.cancel(TASK)
    expect(host.terminal.close).toHaveBeenCalledWith({ terminalId: 'term-9' })
    const runner2 = createOrcaRunner(fakeHost(), { store: fakeStore({}) })
    await expect(runner2.cancel(TASK)).rejects.toThrow(/paneKey/)
  })
})

describe('createOrcaRunner 构造校验', () => {
  it('缺 host 或 store.listEvents 时抛 TypeError；host 不支持 workspace.create 时错误如实上抛', async () => {
    expect(() => createOrcaRunner(undefined, { store: fakeStore() })).toThrow(TypeError)
    expect(() => createOrcaRunner(fakeHost(), {})).toThrow(TypeError)
    // 走真实包装层（feature 探测在 createOrcaHost 里），fake orca 的 has 拒绝 workspace.create。
    const host = createOrcaHost({
      host: { call: vi.fn(async () => ({})), has: vi.fn(() => false) }
    })
    const runner = createOrcaRunner(host, { store: fakeStore() })
    await expect(runner.launch(TASK)).rejects.toThrow(/host\.has=false/)
  })
})

/**
 * 最小 PowerShell 词法还原（测试口径，只覆盖本模块会生成的形态）：
 * - 引号外的空白是 token 分隔符；
 * - 单引号 '...' 是逐字字符串，内部的 '' 还原成一个 '（PowerShell 唯一单引号转义）；
 * - 双引号 "..." 一并按逐字容错（本模块的 powershell 方言不会产出双引号包裹）；
 * - 其余字符（--hard、$、反引号、反斜杠）在单引号内原样保留。
 * `--` 之后由调用方当作 qodercli 的 query 变参定位参数截取。
 * @param {string} command @returns {string[]}
 */
function tokenizePowerShell(command) {
  const tokens = []
  let current = ''
  let inSingle = false
  let has = false
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (inSingle) {
      if (ch === "'") {
        if (command[i + 1] === "'") {
          current += "'"
          i += 1
        } else {
          inSingle = false
        }
      } else {
        current += ch
      }
      has = true
      continue
    }
    if (ch === "'") {
      inSingle = true
      has = true
      continue
    }
    if (/\s/.test(ch)) {
      if (has) {
        tokens.push(current)
        current = ''
        has = false
      }
      continue
    }
    current += ch
    has = true
  }
  if (has) tokens.push(current)
  return tokens
}

describe('D22 派发命令按 shell 方言引用（真机 T-66：PowerShell 下参数被拆碎）', () => {
  it('方言默认按 process.platform：win32 → powershell，其余 → posix', () => {
    expect(detectShellDialect('win32')).toBe('powershell')
    expect(detectShellDialect('linux')).toBe('posix')
    expect(detectShellDialect('darwin')).toBe('posix')
    // buildHeadlessCommand 的 prompt 参数永远在 `--` 终止符之后
    const posixCmd = buildHeadlessCommand({
      agentKind: 'qoder-cli',
      prompt: 'p',
      shellDialect: 'posix'
    })
    const psCmd = buildHeadlessCommand({
      agentKind: 'qoder-cli',
      prompt: 'p',
      shellDialect: 'powershell'
    })
    expect(posixCmd).toContain(' -- "p"')
    expect(psCmd).toContain(" -- 'p'")
  })

  it('powershell 方言 + -- 终止符：含 4 个双引号与收尾指令的提示词恰好还原为 1 个定位参数', () => {
    // 恰好 4 个双引号（重跑、再试各一对）
    const prompt = '请修复 "重跑" 与 "再试" 两处逻辑'
    expect((prompt.match(/"/g) ?? []).length).toBe(4)
    // 收尾指令里含 `git reset --hard`：若引用失效，--hard 会被拆成独立 token 并被当选项
    const full = `${prompt}${FLEET_WRAP_UP_DIRECTIVE}`
    const command = buildHeadlessCommand({
      agentKind: 'qoder-cli',
      prompt: full,
      shellDialect: 'powershell'
    })
    const argv = tokenizePowerShell(command)
    const dd = argv.indexOf('--')
    expect(dd).toBeGreaterThan(-1) // 终止符存在
    const positionals = argv.slice(dd + 1)
    expect(positionals).toHaveLength(1) // 恰好 1 个提示词参数（未被拆碎）
    expect(positionals[0]).toBe(full.replace(/\r\n?|\n/g, ' ')) // 逐字等于原文（换行折叠为空格）
    expect(positionals[0]).toContain('--hard') // 收尾指令原样在内，但其前缀不是选项
    expect(positionals[0].startsWith('--')).toBe(false)
  })

  it('posix 方言：双引号内转义 \\ " ` $，换行折叠，-- 终止符在 prompt 之前', () => {
    // 显式方言，跨平台稳定（默认值随 process.platform 变化）
    expect(quoteHeadlessArg('他说"重跑"\n再试', 'posix')).toBe('"他说\\"重跑\\" 再试"')
    const quoted = quoteHeadlessArg('a`b$c\\d', 'posix')
    expect(quoted.startsWith('"') && quoted.endsWith('"')).toBe(true)
    expect(quoted).toContain('\\`') // 反引号转义
    expect(quoted).toContain('\\$') // 美元符转义
    expect(quoted).toContain('\\\\') // 反斜杠翻倍
    // powershell 单引号逐字：只有单引号需写成 ''
    expect(quoteHeadlessArg('他说"重跑"\n再试', 'powershell')).toBe(`'他说"重跑" 再试'`)
    expect(quoteHeadlessArg("it's", 'powershell')).toBe("'it''s'")
  })
})

describe('底座 B：无头 CLI 派发 (F-203)', () => {
  const HEADLESS_TASK = {
    ...TASK,
    id: 'T-8',
    agentKind: 'qoder-cli',
    maxTurns: 12,
    worktreeName: 'agent-T-8'
  }

  function headlessHost() {
    const host = fakeHost()
    // 无头派发：workspace.create 不带 agent → host 只回 workspaceId（无 terminalId）
    host.workspace.create = vi.fn(async () => ({ workspaceId: 'identity:wh8' }))
    host.workspace.list = vi.fn(async () => ({
      workspaces: [
        {
          id: 'identity:wh8',
          kind: 'worktree',
          name: 'agent-T-8',
          projectId: 'orca-proj-1',
          path: 'C:\\wt\\agent-T-8',
          branch: 'fleet-agent/agent-T-8',
          hostId: 'local'
        }
      ],
      truncated: false
    }))
    host.terminal.create = vi.fn(async () => ({ terminalId: 'term-h8' }))
    return host
  }

  it('isHeadlessAgentKind：只认 qoder-cli；TUI kind 与脏值都不路由', () => {
    expect(isHeadlessAgentKind('qoder-cli')).toBe(true)
    for (const kind of ['qoder', 'qoder-cn', 'claude-code', 'codex', null, undefined, 42, '']) {
      expect(isHeadlessAgentKind(kind)).toBe(false)
    }
  })

  it('buildHeadlessCommand：print 旗标 + 权限旗标 + 模型旗标 + maxTurns + 引号 prompt；无 prompt 抛错', () => {
    expect(buildHeadlessCommand({ agentKind: 'qoder-cli', prompt: '修一下', maxTurns: 12 })).toBe(
      `qodercli ${HEADLESS_PRINT_FLAGS} --permission-mode ${HEADLESS_PERMISSION_MODE_DEFAULT} -m ${DEFAULT_HEADLESS_MODEL} --max-turns 12 -- ${quoteHeadlessArg('修一下')}`
    )
    expect(HEADLESS_PRINT_FLAGS).toBe('--print --output-format stream-json')
    expect(HEADLESS_PERMISSION_MODE_DEFAULT).toBe('bypass_permissions')
    // D17：未显式给 maxTurns（缺省 / null / 非有限数）→ 补默认上限，否则落 CLI 默认 80 回合
    expect(DEFAULT_HEADLESS_MAX_TURNS).toBe(200)
    for (const missing of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        buildHeadlessCommand({ agentKind: 'qoder-cli', prompt: '修一下', maxTurns: missing })
      ).toContain(`--max-turns ${DEFAULT_HEADLESS_MAX_TURNS}`)
    }
    // 显式正数原样透传（语义不变）
    expect(
      buildHeadlessCommand({ agentKind: 'qoder-cli', prompt: '修一下', maxTurns: 12 })
    ).toContain('--max-turns 12')
    // 显式 0 / 负数仍按既有判据：不带旗标，也不被默认值覆盖
    for (const nonPositive of [0, -5]) {
      expect(
        buildHeadlessCommand({ agentKind: 'qoder-cli', prompt: '修一下', maxTurns: nonPositive })
      ).not.toContain('--max-turns')
    }
    // 引号转义与换行折叠（POSIX 方言显式指定；powershell 见 D22 用例）
    expect(quoteHeadlessArg('他说"重跑"\n再试', 'posix')).toBe('"他说\\"重跑\\" 再试"')
    // prompt 缺失/空白 → 明确抛错（无头没有 TUI 首条消息通道）
    expect(() => buildHeadlessCommand({ agentKind: 'qoder-cli', prompt: '  ' })).toThrow(/prompt/)
    expect(() => buildHeadlessCommand({ agentKind: 'qoder-cli' })).toThrow(/prompt/)
    // F-206 续跑旗标（D84 逐字钉死）：等号形式 `--resume=<id>`，恒在 prompt 之前；脏值/缺省不拼。
    // 续跑同样是无头命令：未给 maxTurns 也补默认上限（D17），顺序仍是 max-turns 在 resume 之前。
    expect(
      buildHeadlessCommand({ agentKind: 'qoder-cli', prompt: '答复', resumeSessionId: 'sess-1' })
    ).toBe(
      `qodercli ${HEADLESS_PRINT_FLAGS} --permission-mode ${HEADLESS_PERMISSION_MODE_DEFAULT} -m ${DEFAULT_HEADLESS_MODEL} --max-turns ${DEFAULT_HEADLESS_MAX_TURNS} --resume=sess-1 -- ${quoteHeadlessArg('答复')}`
    )
    expect(
      buildHeadlessCommand({ agentKind: 'qoder-cli', prompt: 'p', resumeSessionId: '  ' })
    ).not.toContain('--resume')
    expect(buildHeadlessCommand({ agentKind: 'qoder-cli', prompt: 'p' })).not.toContain('--resume')
    // D84：空格形式在真机上是**静默失效**的（qodercli 1.1.108 的 `-r, --resume [id]` 是可选值旗标，
    // 不会吃掉后一个 token → 会话 id 变成 query，CLI 另开一个 0 轮会话）。这里把「不可能再退回空格
    // 形式」钉成断言：命令行里出现的 --resume 只能带等号。
    expect(HEADLESS_RESUME_FLAG).toBe('--resume=')
    const resumed = buildHeadlessCommand({
      agentKind: 'qoder-cli',
      prompt: '答复',
      resumeSessionId: 'sess-1'
    })
    expect(resumed).toContain(`${HEADLESS_RESUME_FLAG}sess-1`)
    expect(resumed).not.toMatch(/--resume\s/)
    // 恶意 sessionId：等号形式没有引号可依托，一律按形状拒发（比"落进引号参数"更强——CLI 侧
    // 不认这个值，落进引号也只是把垃圾送给一个不会接它的旗标）。
    for (const dirty of ['x" ; rm -rf / ;"', 'a b', '--print', '../x', 's;reboot']) {
      expect(() =>
        buildHeadlessCommand({ agentKind: 'qoder-cli', prompt: 'p', resumeSessionId: dirty })
      ).toThrow(/sessionId/)
    }
    // 合法形状含 UUID 与 CLI 实际会给的带连字符 id：不能被形状防线误杀（误杀 = 续跑通道全线失效）
    expect(headlessResumeArg('7113961e-9c31-4a02-8f0a-0f2b1c9d3e4f')).toBe(
      '--resume=7113961e-9c31-4a02-8f0a-0f2b1c9d3e4f'
    )
    expect(isSafeHeadlessSessionId('7113961e-9c31-4a02')).toBe(true)
    expect(isSafeHeadlessSessionId('x'.repeat(HEADLESS_SESSION_ID_MAX_LENGTH))).toBe(true)
    expect(isSafeHeadlessSessionId('x'.repeat(HEADLESS_SESSION_ID_MAX_LENGTH + 1))).toBe(false)
    expect(isSafeHeadlessSessionId(null)).toBe(false)
    expect(isSafeHeadlessSessionId('-lead')).toBe(false)
  })

  // D84 交付口径：整条命令行**逐字符**钉死。字面量而不是模板拼接是刻意的——上一条用例拼的是常量，
  // 常量被改回空格形式时它照样绿；这条只在字面形状变了时才红（实机 qodercli 1.1.108：
  // `-r, --resume [id]` 是可选值旗标，只有等号形式能把会话 id 交给它）。
  it('D84：无头续跑命令行逐字符形状（POSIX / PowerShell 两方言）', () => {
    const posix = buildHeadlessCommand({
      agentKind: 'qoder-cli',
      prompt: '修一下登录页',
      resumeSessionId: 'e3be3c5b-1f2a-4b8c-9d0e-112233445566',
      maxTurns: 200,
      model: 'Efficient',
      shellDialect: 'posix'
    })
    expect(posix).toBe(
      'qodercli --print --output-format stream-json --permission-mode bypass_permissions -m Efficient --max-turns 200 --resume=e3be3c5b-1f2a-4b8c-9d0e-112233445566 -- "修一下登录页"'
    )
    expect(posix.match(/--resume/g)?.length).toBe(1)
    const ps = buildHeadlessCommand({
      agentKind: 'qoder-cli',
      prompt: '修一下登录页',
      resumeSessionId: 'e3be3c5b-1f2a-4b8c-9d0e-112233445566',
      maxTurns: 200,
      model: 'Efficient',
      shellDialect: 'powershell'
    })
    // PowerShell 只有正文引号换档（单引号逐字串），旗标段与 POSIX 逐字相同——`--resume=<id>` 两侧
    // 没有任何引号可换，这正是等号形式跨平台的原因。
    expect(ps).toBe(
      "qodercli --print --output-format stream-json --permission-mode bypass_permissions -m Efficient --max-turns 200 --resume=e3be3c5b-1f2a-4b8c-9d0e-112233445566 -- '修一下登录页'"
    )
    // 续跑旗标永远排在 `--` 分隔符之前（排在后面就变成 query 的一部分）。
    expect(posix.indexOf('--resume=')).toBeLessThan(posix.indexOf(' -- '))
    expect(ps.indexOf('--resume=')).toBeLessThan(ps.indexOf(' -- '))
  })

  it('模型旗标：默认 Efficient 在 -- 之前；task.model 覆盖、空值回落、两方言 token 序列一致', () => {
    expect(DEFAULT_HEADLESS_MODEL).toBe('Efficient')
    const beforeTerminator = (cmd) => cmd.slice(0, cmd.indexOf(' -- '))
    const ps = buildHeadlessCommand({
      agentKind: 'qoder-cli',
      prompt: 'p',
      shellDialect: 'powershell'
    })
    const argv = tokenizePowerShell(ps)
    const mIdx = argv.indexOf('-m')
    expect(mIdx).toBeGreaterThan(-1)
    expect(argv[mIdx + 1]).toBe(DEFAULT_HEADLESS_MODEL)
    expect(mIdx).toBeLessThan(argv.indexOf('--')) // 模型旗标在终止符之前
    // 环境变量最终经 resolveHeadlessModel 落到 task.model；命令串跟随变化
    const custom = buildHeadlessCommand({
      agentKind: 'qoder-cli',
      prompt: 'p',
      model: 'DeepSeek-Flash'
    })
    expect(custom).toContain('-m DeepSeek-Flash')
    expect(custom).not.toContain('-m Efficient')
    // 空字符串 → 回落默认（未设时 task.model 缺失，同样回落）
    expect(buildHeadlessCommand({ agentKind: 'qoder-cli', prompt: 'p', model: '' })).toContain(
      `-m ${DEFAULT_HEADLESS_MODEL}`
    )
    // 受控字面量不含空格：PowerShell 与 POSIX 在终止符之前的 token 序列完全相同
    const posixCustom = buildHeadlessCommand({
      agentKind: 'qoder-cli',
      prompt: 'p',
      model: 'DeepSeek-Flash',
      shellDialect: 'posix'
    })
    expect(beforeTerminator(custom)).toBe(beforeTerminator(posixCustom))
  })

  it('D33：脏模型值一律回落默认，命令行不多出任何可执行片段', () => {
    const dirtyValues = [
      'Efficient; Remove-Item -Recurse /',
      'Efficient $(whoami)',
      'Efficient `id`',
      'Efficient "x"',
      "Efficient 'x'",
      'Efficient & calc.exe',
      'Efficient | Out-Host',
      'Efficient\nAuto',
      'Efficient\\',
      'Efficient `| sh`'
    ]
    for (const dialect of ['powershell', 'posix']) {
      const baseline = buildHeadlessCommand({
        agentKind: 'qoder-cli',
        prompt: 'p',
        shellDialect: dialect
      })
      expect(baseline).toContain(`-m ${DEFAULT_HEADLESS_MODEL}`)
      for (const model of dirtyValues) {
        const command = buildHeadlessCommand({
          agentKind: 'qoder-cli',
          prompt: 'p',
          model,
          shellDialect: dialect
        })
        // 回落 = 与默认命令逐字相同：脏值一个字都进不了命令行
        expect(command).toBe(baseline)
      }
      // 合法值跟随，且仍是终止符之前的单个裸 token
      const legal = buildHeadlessCommand({
        agentKind: 'qoder-cli',
        prompt: 'p',
        model: 'DeepSeek-Flash',
        shellDialect: dialect
      })
      expect(legal).toContain('-m DeepSeek-Flash')
      expect(legal).not.toContain(`-m ${DEFAULT_HEADLESS_MODEL}`)
    }
    const argv = tokenizePowerShell(
      buildHeadlessCommand({ agentKind: 'qoder-cli', prompt: 'p', model: 'Efficient; rm -rf /' })
    )
    expect(argv.slice(argv.indexOf('-m') + 1, argv.indexOf('--'))).toEqual([
      DEFAULT_HEADLESS_MODEL,
      '--max-turns',
      String(DEFAULT_HEADLESS_MAX_TURNS)
    ])
  })

  it('D33：headlessModelArg 与 isSafeHeadlessModel 的形态口径（字母数字与 . _ - : /）', () => {
    for (const ok of ['Efficient', 'Auto', 'Qwen4-Max', 'qwen3:32b', 'vendor/model.v1_x']) {
      expect(isSafeHeadlessModel(ok)).toBe(true)
      expect(headlessModelArg(ok)).toBe(ok)
    }
    for (const bad of [
      '',
      '   ',
      'a b',
      'a;b',
      'a|b',
      'a$b',
      'a`b',
      'a"b',
      "a'b",
      'a\\b',
      'a\nb'
    ]) {
      expect(isSafeHeadlessModel(bad)).toBe(false)
      expect(headlessModelArg(bad)).toBe(DEFAULT_HEADLESS_MODEL)
    }
    expect(isSafeHeadlessModel(undefined)).toBe(false)
    expect(headlessModelArg(null)).toBe(DEFAULT_HEADLESS_MODEL)
    // 纯数字形态合法（env 落到字符串 '42' 这类值没有 shell 风险），与 42 这样的非字符串一起按类型拒绝
    expect(headlessModelArg(42)).toBe(DEFAULT_HEADLESS_MODEL)
  })

  // D35：补 D33 的漏——打头的 `-` 过得了原字符类，却被 CLI 当成新旗标，吃掉 `-m` 的参数位。
  it('D35：以 - 开头的值一律拒，形态口径只拦打头不拦中间', () => {
    for (const bad of ['-m', '-/evil', '--output-format=json', '-', '--max-turns=1']) {
      expect(isSafeHeadlessModel(bad)).toBe(false)
      expect(headlessModelArg(bad)).toBe(DEFAULT_HEADLESS_MODEL)
    }
    // `-` 在中间是具名模型名的正常字符，默认档与既有候选必须继续通过。
    for (const ok of ['Efficient', 'DeepSeek-Flash', 'Qwen4-Max', 'ns/model:tag']) {
      expect(isSafeHeadlessModel(ok)).toBe(true)
      expect(headlessModelArg(ok)).toBe(ok)
    }
    // 长度上限：真实档位没有 64 字符以上的写法，超界只会把命令行推向宿主的 4096 上限。
    expect(isSafeHeadlessModel('A'.repeat(HEADLESS_MODEL_MAX_LENGTH))).toBe(true)
    expect(isSafeHeadlessModel('A'.repeat(HEADLESS_MODEL_MAX_LENGTH + 1))).toBe(false)
  })

  it('D35：环境变量给 - 开头值时命令行仍是 -m Efficient，token 序列与默认逐字相同', () => {
    for (const dialect of ['powershell', 'posix']) {
      const baseline = buildHeadlessCommand({
        agentKind: 'qoder-cli',
        prompt: 'p',
        shellDialect: dialect
      })
      for (const model of ['--output-format=json', '-/evil', '--max-turns=1', '-m']) {
        const command = buildHeadlessCommand({
          agentKind: 'qoder-cli',
          prompt: 'p',
          model,
          shellDialect: dialect
        })
        // 回落 = 与默认命令逐字相同：脏值一个字都进不了命令行，也不多出任何 token
        expect(command).toBe(baseline)
        expect(tokenizePowerShell(command)).toEqual(tokenizePowerShell(baseline))
      }
      // 脏值的主体确实不在命令行里（--output-format 不能验：print 旗标自己就带这个名）
      for (const leaked of ['/evil', 'max-turns=1']) {
        expect(baseline).not.toContain(leaked)
      }
      // argv 里 -m 之后就是模型名本身，没有任何多余片段混在终止符之前
      const argv = tokenizePowerShell(baseline)
      expect(argv.slice(argv.indexOf('-m') + 1, argv.indexOf('--'))).toEqual([
        DEFAULT_HEADLESS_MODEL,
        '--max-turns',
        String(DEFAULT_HEADLESS_MAX_TURNS)
      ])
    }
  })

  it('D33：续跑命令同样带模型旗标，脏值回落同一口径（--resume 路径不漏防线）', () => {
    const resumed = buildHeadlessCommand({
      agentKind: 'qoder-cli',
      prompt: '答复',
      resumeSessionId: 'sess-1',
      model: 'Efficient; Invoke-Expression (Get-Content x)'
    })
    expect(resumed).toContain(`-m ${DEFAULT_HEADLESS_MODEL}`)
    expect(resumed).toContain('--resume')
    expect(resumed).not.toContain('Invoke-Expression')
    expect(resumed).not.toContain(';')
    const legal = buildHeadlessCommand({
      agentKind: 'qoder-cli',
      prompt: '答复',
      resumeSessionId: 'sess-1',
      model: 'DeepSeek-Flash'
    })
    expect(legal).toContain('-m DeepSeek-Flash')
    expect(legal.indexOf('-m DeepSeek-Flash')).toBeLessThan(legal.indexOf(' -- '))
  })

  it('resolveHeadlessMaxTurns：default/explicit 来源判定（命令与派发审计同一口径）', () => {
    expect(resolveHeadlessMaxTurns(undefined)).toEqual({
      maxTurns: DEFAULT_HEADLESS_MAX_TURNS,
      source: 'default'
    })
    expect(resolveHeadlessMaxTurns(null)).toEqual({
      maxTurns: DEFAULT_HEADLESS_MAX_TURNS,
      source: 'default'
    })
    expect(resolveHeadlessMaxTurns(Number.NaN)).toEqual({
      maxTurns: DEFAULT_HEADLESS_MAX_TURNS,
      source: 'default'
    })
    expect(resolveHeadlessMaxTurns(12)).toEqual({ maxTurns: 12, source: 'explicit' })
    // 显式 0/负数不改写为默认值：沿用既有判据（不带旗标）
    expect(resolveHeadlessMaxTurns(0)).toEqual({ maxTurns: null, source: 'explicit' })
    expect(resolveHeadlessMaxTurns(-3)).toEqual({ maxTurns: null, source: 'explicit' })
  })

  it('权限旗标按任务降档，且白名单挡住注入（值要进宿主 shell 的一行命令）', () => {
    // 降档：accept_edits 只放开改文件（真机实证：Bash 仍被拒），需要提交时不能用它
    expect(headlessPermissionFlags('accept_edits')).toBe('--permission-mode accept_edits')
    // 未知值回落默认——绝不把原串拼出去（含空格/分号的值会被 shell 拆成额外旗标，
    // 既可能静默提权也可能删文件）
    expect(headlessPermissionFlags('accept_edits ; rm -rf /')).toBe(
      `--permission-mode ${HEADLESS_PERMISSION_MODE_DEFAULT}`
    )
    for (const bad of [undefined, null, '', 'yolo', 'Bypass_Permissions', 42, {}]) {
      expect(headlessPermissionFlags(bad)).toBe(
        `--permission-mode ${HEADLESS_PERMISSION_MODE_DEFAULT}`
      )
    }
    // 白名单 = qodercli 1.1.107 help 的真实候选（漏一个 = 该档无法按任务选用）
    expect([...HEADLESS_PERMISSION_MODES].sort()).toEqual(
      ['accept_edits', 'auto', 'bypass_permissions', 'default', 'dont_ask', 'plan'].sort()
    )
    // buildHeadlessCommand 端同样只认白名单
    expect(
      buildHeadlessCommand({ agentKind: 'qoder-cli', prompt: 'p', permissionMode: 'nope' })
    ).toContain(`--permission-mode ${HEADLESS_PERMISSION_MODE_DEFAULT}`)
  })

  it('launch 路由：workspace.create 不带 agent/prompt，再 terminal.create 跑无头命令，返回 sessionId: null + 回查 meta', async () => {
    const host = headlessHost()
    const runner = createOrcaRunner(host, { store: fakeStore() })
    const handle = await runner.launch(HEADLESS_TASK)
    expect(handle).toEqual({
      runId: 'identity:wh8',
      paneKey: 'term-h8',
      sessionId: null,
      branch: 'fleet-agent/agent-T-8',
      worktreeName: 'agent-T-8',
      worktreePath: 'C:\\wt\\agent-T-8',
      depsReady: false,
      depChannel: expect.objectContaining({ state: 'skipped', reason: 'worktree_unreachable' })
    })
    expect(host.workspace.create).toHaveBeenCalledWith({
      projectId: 'orca-proj-1',
      name: 'agent-T-8',
      baseBranch: 'main',
      setup: 'skip',
      open: false
    })
    expect('agent' in host.workspace.create.mock.calls[0][0]).toBe(false)
    expect(host.terminal.create).toHaveBeenCalledWith({
      workspaceId: 'identity:wh8',
      title: 'fleet T-8',
      // WP3.2：无头命令行的 prompt 参数 = 原文 + 收尾指令（quoteHeadlessArg 把换行折成一行）
      command: `qodercli ${HEADLESS_PRINT_FLAGS} --permission-mode ${HEADLESS_PERMISSION_MODE_DEFAULT} -m ${DEFAULT_HEADLESS_MODEL} --max-turns 12 -- ${quoteHeadlessArg(`${HEADLESS_TASK.prompt}${FLEET_WRAP_UP_DIRECTIVE}`)}`
    })
    // agent 通道（workspace.create{agent} / agent.resume）都不应被触碰：无头走 terminal.create + 裸 CLI
    expect(host.agent.resume).not.toHaveBeenCalled()
  })

  it('无头路径也带出 head，且回查时机在 terminal.create 之前（fork 点读数的成立前提）', async () => {
    const host = headlessHost()
    const order = []
    host.workspace.create = vi.fn(async () => {
      order.push('create')
      return { workspaceId: 'identity:wh8' }
    })
    host.workspace.list = vi.fn(async () => {
      order.push('list')
      return {
        workspaces: [
          {
            id: 'identity:wh8',
            name: 'agent-T-8',
            branch: 'fleet-agent/agent-T-8',
            head: 'deadbeef'
          }
        ],
        truncated: false
      }
    })
    host.terminal.create = vi.fn(async () => {
      order.push('terminal')
      return { terminalId: 'term-h8' }
    })
    const runner = createOrcaRunner(host, { store: fakeStore() })
    const handle = await runner.launch({ ...HEADLESS_TASK, base: null })
    expect(handle.head).toBe('deadbeef')
    // 缺省 base 时多一次 create **之前**的 list（D69 主线解析要 projectId/path）；
    // 回查那条 list 仍夹在 create 与 terminal.create 中间：agent 进程还没起，worktree 里没有
    // 本任务的提交，读到的 head 即 fork 点（所以可作 diff 起点，但不再当基线）。
    expect(order.slice(1)).toEqual(['create', 'list', 'terminal'])
    expect(order[0]).toBe('list')
  })

  it('TUI kind 不受影响：qoder 仍走 workspace.create{agent}，不触碰 terminal.create', async () => {
    const host = headlessHost()
    const runner = createOrcaRunner(host, { store: fakeStore() })
    await runner.launch({ ...TASK, agentKind: 'qoder' })
    const params = host.workspace.create.mock.calls[0][0]
    expect(params.agent).toBe('qoder')
    expect(host.terminal.create).not.toHaveBeenCalled()
  })

  it('无头 resume：同一 workspace 新开终端跑 --resume，不再建 workspace，返回 {runId,paneKey,sessionId}', async () => {
    const host = headlessHost()
    const store = fakeStore({
      'T-8': [
        {
          id: 1,
          taskId: 'T-8',
          kind: 'launched',
          // 真机形状：launch 时 sessionId 为 null，result 事件收口后由调度器补记（F-303 链路）
          payload: { runId: 'identity:wh8', paneKey: 'term-h8', sessionId: '7113961e-9c31-4a02' },
          at: '2026-01-01T00:00:00Z'
        }
      ]
    })
    const runner = createOrcaRunner(host, { store })
    const handle = await runner.resume(
      { ...HEADLESS_TASK, text: 'app.py 里没有 greet，补上即可' },
      {}
    )
    // ③ 返回形状
    expect(handle).toEqual({
      runId: 'identity:wh8',
      paneKey: 'term-h8',
      sessionId: '7113961e-9c31-4a02'
    })
    // ② 复用既有 workspace：绝不重走 workspace.create（F-206「同一 worktree」的前提）
    expect(host.workspace.create).not.toHaveBeenCalled()
    expect(host.agent.resume).not.toHaveBeenCalled()
    // ① 新终端的命令串：print 旗标 + 默认权限档 + --resume=<sessionId>（D84 等号形式），答复文本是最后的引号参数
    expect(host.terminal.create).toHaveBeenCalledTimes(1)
    const params = host.terminal.create.mock.calls[0][0]
    expect(params.workspaceId).toBe('identity:wh8')
    expect(params.title).toBe('fleet T-8')
    expect(params.command).toContain('--print')
    expect(params.command).toContain('--output-format stream-json')
    expect(params.command).toContain(`--permission-mode ${HEADLESS_PERMISSION_MODE_DEFAULT}`)
    expect(params.command).toContain('--resume=7113961e-9c31-4a02')
    // 续跑同样带模型旗标，且位于 -- 终止符之前
    expect(params.command).toContain(`-m ${DEFAULT_HEADLESS_MODEL}`)
    expect(params.command.indexOf(`-m ${DEFAULT_HEADLESS_MODEL}`)).toBeLessThan(
      params.command.indexOf(' -- ')
    )
    // maxTurns 护栏随行复用（HEADLESS_TASK.maxTurns=12）
    expect(params.command).toContain('--max-turns 12')
    // 答复正文只做引号参数，且恒为最后一个参数（不被拆进 shell 拼接）
    expect(params.command.endsWith(quoteHeadlessArg('app.py 里没有 greet，补上即可'))).toBe(true)
  })

  it('无头 resume：扁平参数（workspaceId/sessionId）优先于时间线；opts.answer 兜底答复文本', async () => {
    const host = headlessHost()
    host.terminal.create = vi.fn(async () => ({ terminalId: 'term-r2' }))
    const store = fakeStore({
      'T-8': [
        {
          id: 1,
          taskId: 'T-8',
          kind: 'launched',
          payload: { runId: 'identity:wh8', paneKey: 'term-h8', sessionId: 'sess-timeline' },
          at: '2026-01-01T00:00:00Z'
        }
      ]
    })
    const runner = createOrcaRunner(host, { store })
    const handle = await runner.resume({
      id: 'T-8',
      agentKind: 'qoder-cli',
      text: '继续',
      sessionId: 'sess-flat',
      workspaceId: 'identity:other',
      permissionMode: 'accept_edits',
      model: 'Qwen4-Max'
    })
    expect(handle).toEqual({ runId: 'identity:other', paneKey: 'term-r2', sessionId: 'sess-flat' })
    const params = host.terminal.create.mock.calls[0][0]
    expect(params.workspaceId).toBe('identity:other')
    expect(params.command).toContain('--resume=sess-flat')
    expect(params.command).toContain('--permission-mode accept_edits')
    expect(params.command).toContain('-m Qwen4-Max') // 续跑覆盖随行生效
    expect(params.command).not.toContain('sess-timeline')
    // opts.answer 旧调用形状仍可作答复文本（TaskRow 不带 text 时）
    host.terminal.create = vi.fn(async () => ({ terminalId: 'term-r3' }))
    await runner.resume(
      { ...HEADLESS_TASK, workspaceId: 'identity:wh8', sessionId: 'sess-x' },
      { answer: '答复B' }
    )
    expect(host.terminal.create.mock.calls[0][0].command.endsWith(quoteHeadlessArg('答复B'))).toBe(
      true
    )
  })

  it('无头 resume 缺 sessionId：抛错且一个 host 调用都不发（拒绝静默新开首轮丢会话）', async () => {
    const host = headlessHost()
    const store = fakeStore({
      'T-8': [
        {
          id: 1,
          taskId: 'T-8',
          kind: 'launched',
          payload: { runId: 'identity:wh8', paneKey: 'term-h8', sessionId: null },
          at: '2026-01-01T00:00:00Z'
        }
      ]
    })
    const runner = createOrcaRunner(host, { store })
    await expect(runner.resume({ ...HEADLESS_TASK, text: '再试' })).rejects.toThrow(/sessionId/)
    expect(host.workspace.create).not.toHaveBeenCalled()
    expect(host.terminal.create).not.toHaveBeenCalled()
    expect(host.agent.resume).not.toHaveBeenCalled()
    expect(host.terminal.sendText).not.toHaveBeenCalled()
  })

  it('无头 resume 缺 workspace / 缺答复文本：同样 fail-loud，不落新 run', async () => {
    const host = headlessHost()
    const noLaunch = createOrcaRunner(host, { store: fakeStore({}) })
    await expect(
      noLaunch.resume({ id: 'T-99', agentKind: 'qoder-cli', text: '继续', sessionId: 's1' })
    ).rejects.toThrow(/workspace/)
    expect(host.terminal.create).not.toHaveBeenCalled()
    const withWs = createOrcaRunner(host, {
      store: fakeStore({
        'T-8': [
          {
            id: 1,
            taskId: 'T-8',
            kind: 'launched',
            payload: { runId: 'identity:wh8', paneKey: 'term-h8', sessionId: 'sess-1' },
            at: '2026-01-01T00:00:00Z'
          }
        ]
      })
    })
    await expect(withWs.resume(HEADLESS_TASK)).rejects.toThrow(/text/)
    expect(host.terminal.create).not.toHaveBeenCalled()
  })

  it('无头 cancel 仍关 paneKey 终端（resume 开放不影响 cancel 路径）', async () => {
    const host = headlessHost()
    const store = fakeStore({
      'T-8': [
        {
          id: 1,
          taskId: 'T-8',
          kind: 'launched',
          payload: { runId: 'identity:wh8', paneKey: 'term-h8', sessionId: null },
          at: '2026-01-01T00:00:00Z'
        }
      ]
    })
    const runner = createOrcaRunner(host, { store })
    await runner.cancel(HEADLESS_TASK)
    expect(host.terminal.close).toHaveBeenCalledWith({ terminalId: 'term-h8' })
  })
})

/**
 * E6（PRD 决议 28/29②）：超时自动续跑**复用原工作树**。runner 侧的落地手段是 launch 的
 * `reuseWorkspaceId` 档——跳过 workspace.create，直接在既有 workspace 里 terminal.create。
 * 旧路每次都 workspace.create，宿主撞名时自己加 `-2`/`-3` 后缀（真机 fleet-agent/agent-T-51-2、
 * agent-T-51-3；分支名同源一起长出），原树就此失去库里唯一指针、未提交改动烂在里面。
 * 复用树 ≠ 复用 run：新一轮仍是新进程、新终端、新 --max-turns 回合预算。
 */
describe('E6 超时轮复用原工作树（runner 的 reuseWorkspaceId 档）', () => {
  const TREE = {
    id: 'T-51',
    title: 't',
    prompt: '原任务提示词',
    projectId: 'orca-proj-1',
    agentKind: 'qoder-cli',
    maxTurns: 200,
    worktreeName: 'agent-T-51',
    base: 'feat/fleet-console'
  }

  /** 一棵活着的树：workspace.list 里只有 identity:wh51，terminal.create 每次给新 id。 */
  function treeHost() {
    const host = fakeHost()
    let termSeq = 0
    host.workspace.create = vi.fn(async () => ({ workspaceId: 'identity:wh51-new' }))
    host.workspace.list = vi.fn(async () => ({
      workspaces: [
        {
          id: 'identity:wh51',
          name: 'agent-T-51',
          path: 'C:\\wt\\agent-T-51',
          branch: 'fleet-agent/agent-T-51'
        }
      ],
      truncated: false
    }))
    host.terminal.create = vi.fn(async () => ({ terminalId: `term-h51-${(termSeq += 1)}` }))
    return host
  }

  it('reuseWorkspaceId：不建工作树，在原 workspace 里起新终端，runId 即原 workspaceId', async () => {
    const host = treeHost()
    const execFile = vi.fn(async () => ({ stdout: '', code: 0 }))
    const runner = createOrcaRunner(host, { store: fakeStore(), execFile })

    const handle = await runner.launch({ ...TREE, reuseWorkspaceId: 'identity:wh51' })

    expect(host.workspace.create).not.toHaveBeenCalled() // 一条新建工作树的宿主调用都没有
    expect(handle.runId).toBe('identity:wh51')
    expect(handle.paneKey).toBe('term-h51-1') // 新终端（旧终端归上一轮，由调度层关）
    expect(handle.sessionId).toBeNull() // 干净新会话（锚点缺失的降级档，不换树）
    expect(handle.worktreeName).toBe('agent-T-51') // 回查到的还是那棵树
    const command = host.terminal.create.mock.calls[0][0].command
    expect(command).toContain('--max-turns 200') // 回合计数重新起算
    expect(command).not.toContain('--resume')
    expect(host.terminal.create.mock.calls[0][0].workspaceId).toBe('identity:wh51')
    // 复用轮不重新解析 fork 基线（树已在原地），也不发任何 git 动词：未提交改动没人碰
    expect(execFile).not.toHaveBeenCalled()
    const invoked = execFile.mock.calls.map((call) => call.join(' ')).join('\n')
    for (const verb of ['stash', 'checkout', 'restore', 'clean', 'reset', 'rm -rf']) {
      expect(invoked).not.toContain(verb)
    }
  })

  it('对照：不带 reuseWorkspaceId 的首派照旧建工作树（复用档没把首派一起改掉）', async () => {
    const host = treeHost()
    const runner = createOrcaRunner(host, { store: fakeStore() })

    await runner.launch(TREE)

    expect(host.workspace.create).toHaveBeenCalledTimes(1)
    expect(host.workspace.create.mock.calls[0][0]).toMatchObject({
      name: 'agent-T-51',
      baseBranch: 'feat/fleet-console'
    })
  })

  it('空白串 reuseWorkspaceId 等同没给（不误触发复用档）', async () => {
    const host = treeHost()
    const runner = createOrcaRunner(host, { store: fakeStore() })

    await runner.launch({ ...TREE, reuseWorkspaceId: '   ' })

    expect(host.workspace.create).toHaveBeenCalledTimes(1)
  })

  it('底座 A（TUI）没有同树重开的宿主面：如实抛错，绝不 workspace.create 换树', async () => {
    const host = treeHost()
    const runner = createOrcaRunner(host, { store: fakeStore() })

    await expect(
      runner.launch({ ...TREE, agentKind: 'claude-code', reuseWorkspaceId: 'identity:wh51' })
    ).rejects.toThrow(/拒绝另建一棵新树/)
    expect(host.workspace.create).not.toHaveBeenCalled()
    expect(host.terminal.create).not.toHaveBeenCalled()
  })
})

/**
 * D22c：提示词走文件通道。真机 T-75 字节级证据：PowerShell 5.1 重拼 Win32 命令行时不转义内嵌
 * 双引号，提示词里所有 `"` 在到达 qodercli 前就丢了——引用不可能是无损载体。所以正文只落文件，
 * 命令行只送指针 + `--attachment <path>`；D23 的尾部截断随之失效（提示词长度与命令长度解耦）。
 */
describe('D22c 提示词文件通道：正文永不进 argv', () => {
  const NASTY_PROMPT = [
    '修 "重跑" 与 "再试" 两处',
    "单引号 it's 也要原样",
    '反斜杠 C:\\wt\\a 与注册表 HKEY\\Software',
    '美元 $HOME 和反引号 `date`',
    '选项片段 --hard 与 --force-with-lease'
  ].join('\n')
  const PROMPT_FILE = 'C:/Users/Admin/AppData/Local/Temp/fleet-dispatch/T-8.prompt.txt'

  it('fleetDispatchPromptPath：临时目录 fleet-dispatch/<taskId>.prompt.txt，正斜杠、无空格、非法字符折叠', () => {
    const path = fleetDispatchPromptPath('T-8', 'C:\\Users\\Admin\\AppData\\Local\\Temp')
    expect(path).toBe(`C:/Users/Admin/AppData/Local/Temp/${FLEET_DISPATCH_DIR_NAME}/T-8.prompt.txt`)
    expect(path).not.toContain('\\')
    expect(path).not.toContain(' ')
    // 任务号里的空格/斜杠/点途都被折叠，不能拼出路径穿越或带空格的命令行 token
    expect(fleetDispatchPromptPath('T 9/../x', '/tmp')).toBe(
      '/tmp/fleet-dispatch/T_9_.._x.prompt.txt'
    )
    expect(fleetDispatchPromptPath('', '/tmp/')).toBe('/tmp/fleet-dispatch/task.prompt.txt')
  })

  it('promptFile 存在时：命令行只有指针与 --attachment 路径，正文任何片段都不出现', () => {
    const command = buildHeadlessCommand({
      agentKind: 'qoder-cli',
      prompt: NASTY_PROMPT,
      promptFile: PROMPT_FILE,
      shellDialect: 'powershell'
    })
    for (const fragment of [
      '重跑',
      '再试',
      "it's",
      'C:\\wt\\a',
      '$HOME',
      '`date`',
      '--hard',
      '--force-with-lease'
    ]) {
      expect(command).not.toContain(fragment)
    }
    // 双引号/反斜杠一个都不能有（指针与路径本身不含这两类字符）
    expect(command).not.toContain('"')
    expect(command).not.toContain('\\')
    const argv = tokenizePowerShell(command)
    const dd = argv.indexOf('--')
    expect(dd).toBeGreaterThan(-1)
    // 终止符之后恰好一个定位参数：指针（不被拆碎，也不会把指针当选项）
    expect(argv.slice(dd + 1)).toEqual([dispatchPointerText(PROMPT_FILE)])
    expect(dispatchPointerText(PROMPT_FILE)).toContain(PROMPT_FILE)
    // --attachment 是 -- 之前的独立旗标，其值就是普通路径 token；指针仍在终止符之后
    const attach = argv.indexOf(DISPATCH_PROMPT_ATTACHMENT_FLAG)
    expect(attach).toBeGreaterThan(-1)
    expect(attach).toBeLessThan(dd)
    expect(argv[attach + 1]).toBe(PROMPT_FILE)
  })

  it('posix 方言同样只送指针：--attachment <path> 在 -- 之前，指针完整在一个引号参数里', () => {
    const command = buildHeadlessCommand({
      agentKind: 'qoder-cli',
      prompt: NASTY_PROMPT,
      promptFile: PROMPT_FILE,
      shellDialect: 'posix'
    })
    expect(command).toContain(`--attachment ${quoteHeadlessArg(PROMPT_FILE, 'posix')} -- `)
    expect(command.endsWith(quoteHeadlessArg(dispatchPointerText(PROMPT_FILE), 'posix'))).toBe(true)
    expect(command).not.toContain('重跑')
    expect(command).not.toContain('--hard')
  })

  it('D27b：临时目录含空格（用户名带空格）时 --attachment 值仍是一个整体 token，指针路径同口径', () => {
    const SPACED_FILE = 'C:/Users/First Last/AppData/Local/Temp/fleet-dispatch/T-8.prompt.txt'
    // PowerShell：单引号包裹，空格不拆参数
    const psCmd = buildHeadlessCommand({
      agentKind: 'qoder-cli',
      prompt: NASTY_PROMPT,
      promptFile: SPACED_FILE,
      shellDialect: 'powershell'
    })
    const psArgv = tokenizePowerShell(psCmd)
    const psAttach = psArgv.indexOf(DISPATCH_PROMPT_ATTACHMENT_FLAG)
    expect(psAttach).toBeGreaterThan(-1)
    expect(psArgv[psAttach + 1]).toBe(SPACED_FILE)
    const psDd = psArgv.indexOf('--')
    expect(psArgv.slice(psDd + 1)).toEqual([dispatchPointerText(SPACED_FILE)])

    // POSIX：双引号包裹，空格同样不拆参数
    const posixCmd = buildHeadlessCommand({
      agentKind: 'qoder-cli',
      prompt: NASTY_PROMPT,
      promptFile: SPACED_FILE,
      shellDialect: 'posix'
    })
    expect(posixCmd).toContain(`--attachment ${quoteHeadlessArg(SPACED_FILE, 'posix')} -- `)
    expect(posixCmd).not.toContain('重跑')
  })

  it('真实临时目录往返：写入的字节与输入完全一致（UTF-8、不丢引号/反斜杠/换行）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'fleet-dispatch-'))
    try {
      const file = fleetDispatchPromptPath('T-8', root)
      expect(file.startsWith(root.replace(/\\/g, '/'))).toBe(true)
      await writeDispatchPromptFile(file, NASTY_PROMPT)
      const bytes = await readFile(file)
      expect(bytes.equals(Buffer.from(NASTY_PROMPT, 'utf8'))).toBe(true)
      expect(await readFile(file, 'utf8')).toBe(NASTY_PROMPT)
      expect(await removeDispatchPromptFile(file)).toBe(true)
      await expect(readFile(file)).rejects.toThrow()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('写入抛错原样上抛（调度器据此退回内联兜底并记 prompt.file_fallback）', async () => {
    const fs = {
      mkdir: vi.fn(async () => {}),
      writeFile: vi.fn(async () => {
        throw new Error('EACCES: permission denied')
      })
    }
    await expect(
      writeDispatchPromptFile('/tmp/fleet-dispatch/T-8.prompt.txt', 'x', { fs })
    ).rejects.toThrow('EACCES')
  })

  it('删除失败吞掉并返回 false（终态收口不能被清理失败拖垮）', async () => {
    const unlink = vi.fn(async () => {
      throw new Error('ENOENT')
    })
    expect(await removeDispatchPromptFile('/tmp/x', { fs: { unlink } })).toBe(false)
    expect(
      await removeDispatchPromptFile('/tmp/x', { fs: { unlink: vi.fn(async () => {}) } })
    ).toBe(true)
  })

  it('launch：task.promptFile 时 terminal.create 的命令只有指针，正文不经过无头命令行', async () => {
    const host = fakeHost()
    host.workspace.create = vi.fn(async () => ({ workspaceId: 'identity:wh8' }))
    host.workspace.list = vi.fn(async () => ({ workspaces: [], truncated: false }))
    host.terminal.create = vi.fn(async () => ({ terminalId: 'term-h8' }))
    const runner = createOrcaRunner(host, { store: fakeStore() })
    await runner.launch({
      ...TASK,
      id: 'T-8',
      agentKind: 'qoder-cli',
      worktreeName: 'agent-T-8',
      prompt: NASTY_PROMPT,
      promptFile: PROMPT_FILE,
      shellDialect: 'powershell'
    })
    const command = host.terminal.create.mock.calls[0][0].command
    expect(command).toContain(`--attachment ${quoteHeadlessArg(PROMPT_FILE, 'powershell')}`)
    expect(command).toContain(
      ` -- ${quoteHeadlessArg(dispatchPointerText(PROMPT_FILE), 'powershell')}`
    )
    expect(command).not.toContain('重跑')
    expect(command).not.toContain('--hard')
  })
})

/**
 * 5.1（CodeRabbit 5020704385）：提示词文件路径按 taskId 可预测，防线因此不能靠「猜不到路径」，
 * 只能靠「即便猜到也写不进去」——目录私有 + 文件独占创建（`wx`），且清理只动自己写过的那个文件。
 * 注入替身断言标志/权限/拒绝分支；真实链接两条在能建链的环境跑（Windows 无权限时跳过）。
 */
describe('5.1 提示词文件写入拒绝跟随已存在条目', () => {
  const FILE = '/tmp/fleet-dispatch/T-8.prompt.txt'
  const DIR = '/tmp/fleet-dispatch'

  /**
   * 有状态 fs 端口：`dir`/`file` 给出 lstat 的形状（null = 条目不存在），文件存在时 writeFile 抛
   * EEXIST（正是 `wx` 的语义），unlink 会把文件条目清掉。
   * @param {{ dir?: { kind: string, mode?: number, uid?: number }, file?: { kind: string, mode?: number }|null,
   *   primitives?: string[] }} [shape] primitives 用于造「调度器那种没有 lstat 的内存 fs」
   */
  function dispatchFsPort({ dir = { kind: 'dir', mode: 0o700 }, file = null, primitives } = {}) {
    const calls = { mkdir: [], writeFile: [], unlink: [] }
    let fileEntry = file
    const asStat = (kind, extra = {}) => ({
      isSymbolicLink: () => kind === 'symlink',
      isDirectory: () => kind === 'dir',
      isFile: () => kind === 'file',
      ...extra
    })
    const full = {
      async mkdir(path, opts) {
        calls.mkdir.push({ path, opts })
      },
      async lstat(path) {
        if (path === FILE) {
          if (fileEntry === null) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
          return asStat(fileEntry.kind, { mode: fileEntry.mode })
        }
        return asStat(dir.kind, { mode: dir.mode, uid: dir.uid })
      },
      async writeFile(path, text, opts) {
        calls.writeFile.push({ path, text, opts })
        if (fileEntry !== null) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' })
      },
      async unlink(path) {
        calls.unlink.push(path)
        if (path === FILE) fileEntry = null
      }
    }
    if (!Array.isArray(primitives)) return { calls, ...full }
    const picked = { calls }
    for (const name of primitives) picked[name] = full[name]
    return picked
  }

  it('目录按 0o700 建、文件按 wx + 0o600 独占写（标志与权限的正面断言）', async () => {
    const fs = dispatchFsPort()
    await writeDispatchPromptFile(FILE, '正文', { fs })
    expect(fs.calls.mkdir).toEqual([{ path: DIR, opts: { recursive: true, mode: 0o700 } }])
    expect(fs.calls.writeFile).toEqual([
      { path: FILE, text: '正文', opts: { encoding: 'utf8', flag: 'wx', mode: 0o600 } }
    ])
    expect(fs.calls.unlink).toEqual([])
  })

  it('派发目录本身是符号链接 → 拒写，一个字节都不落到链接指向的地方', async () => {
    const fs = dispatchFsPort({ dir: { kind: 'symlink', mode: 0o700 } })
    await expect(writeDispatchPromptFile(FILE, '正文', { fs })).rejects.toThrow(/符号链接/)
    expect(fs.calls.writeFile).toEqual([])
  })

  it('派发目录不是目录（被文件占了）→ 拒写', async () => {
    const fs = dispatchFsPort({ dir: { kind: 'file', mode: 0o600 } })
    await expect(writeDispatchPromptFile(FILE, '正文', { fs })).rejects.toThrow(/不是目录/)
    expect(fs.calls.writeFile).toEqual([])
  })

  it.skipIf(!POSIX_MODE)('派发目录允许组/其他用户访问 → 拒写（POSIX 才有位掩码语义）', async () => {
    const fs = dispatchFsPort({ dir: { kind: 'dir', mode: 0o40775 } })
    await expect(writeDispatchPromptFile(FILE, '正文', { fs })).rejects.toThrow(/拒绝写入/)
    expect(fs.calls.writeFile).toEqual([])
  })

  it.skipIf(!POSIX_MODE)('派发目录属主不是当前用户 → 拒写（POSIX 才有属主语义）', async () => {
    const fs = dispatchFsPort({
      dir: { kind: 'dir', mode: 0o700, uid: (process.getuid?.() ?? 0) + 1000 }
    })
    await expect(writeDispatchPromptFile(FILE, '正文', { fs })).rejects.toThrow(/属主不是当前用户/)
    expect(fs.calls.writeFile).toEqual([])
  })

  it('同任务上一轮派发留下的普通文件：先核验再删，仍只发一枪 wx 写（再派发不退回内联）', async () => {
    const fs = dispatchFsPort({ file: { kind: 'file', mode: 0o600 } })
    await writeDispatchPromptFile(FILE, '第二轮正文', { fs })
    expect(fs.calls.unlink).toEqual([FILE])
    expect(fs.calls.writeFile).toHaveLength(1)
    expect(fs.calls.writeFile[0].opts.flag).toBe('wx')
    expect(fs.calls.writeFile[0].text).toBe('第二轮正文')
  })

  it('文件位置是符号链接 → 拒写：一枪都不发，也不删别人放的链接', async () => {
    const fs = dispatchFsPort({ file: { kind: 'symlink', mode: 0o777 } })
    await expect(writeDispatchPromptFile(FILE, '正文', { fs })).rejects.toThrow(/拒绝写入以免跟随链接/)
    expect(fs.calls.unlink).toEqual([])
    // 核验在写之前：Windows 的 wx 对悬空链接是放行，这里必须一次都不发。
    expect(fs.calls.writeFile).toEqual([])
  })

  it('文件位置是目录 → 同样拒写', async () => {
    const fs = dispatchFsPort({ file: { kind: 'dir', mode: 0o700 } })
    await expect(writeDispatchPromptFile(FILE, '正文', { fs })).rejects.toThrow(/不是普通文件/)
    expect(fs.calls.unlink).toEqual([])
  })

  it('端口没有 lstat/unlink（调度器那种内存 fs）：已存在时拒覆盖，绝不盲写第二枪', async () => {
    const fs = dispatchFsPort({
      file: { kind: 'file', mode: 0o600 },
      primitives: ['mkdir', 'writeFile']
    })
    await expect(writeDispatchPromptFile(FILE, '正文', { fs })).rejects.toThrow(/无法核验归属/)
    expect(fs.calls.writeFile).toHaveLength(1)
  })

  it('清理只动自己的文件：条目不是普通文件就不删，目录本身永远不碰', async () => {
    const unlink = vi.fn(async () => {})
    for (const kind of ['symlink', 'dir']) {
      const fs = {
        unlink,
        lstat: async () => ({
          isSymbolicLink: () => kind === 'symlink',
          isDirectory: () => kind === 'dir',
          isFile: () => false
        })
      }
      expect(await removeDispatchPromptFile(FILE, { fs })).toBe(false)
    }
    expect(unlink).not.toHaveBeenCalled()

    const missing = {
      unlink: vi.fn(async () => {}),
      lstat: async () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      }
    }
    expect(await removeDispatchPromptFile(FILE, { fs: missing })).toBe(false)
    expect(missing.unlink).not.toHaveBeenCalled()
  })

  it.skipIf(!CAN_SYMLINK)('真实 fs：预建符号链接指向别处时写不进去，链接与目标原样保留', async () => {
    const root = await mkdtemp(join(tmpdir(), 'fleet-dispatch-'))
    const dir = join(root, FLEET_DISPATCH_DIR_NAME)
    const file = fleetDispatchPromptPath('T-8', root)
    const victim = join(root, 'victim.txt')
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await symlink(victim, file)
      await expect(writeDispatchPromptFile(file, '正文')).rejects.toThrow()
      await expect(readFile(victim, 'utf8')).rejects.toThrow() // 目标从未被创建/写入
      expect((await lstat(file)).isSymbolicLink()).toBe(true) // 别人的链接不是我们的文件，不删
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.skipIf(!CAN_SYMLINK)('真实 fs：派发目录被预建成链接时拒写，链接指向的目录里不多出文件', async () => {
    const root = await mkdtemp(join(tmpdir(), 'fleet-dispatch-'))
    const elsewhere = join(root, 'elsewhere')
    const file = fleetDispatchPromptPath('T-8', root)
    try {
      await mkdir(elsewhere, { recursive: true, mode: 0o700 })
      await symlink(elsewhere, join(root, FLEET_DISPATCH_DIR_NAME), 'dir')
      await expect(writeDispatchPromptFile(file, '正文')).rejects.toThrow()
      // 链接指向的目录里什么都没多出来：正文没有顺着目录链接落到别人的树里。
      expect(await readdir(elsewhere)).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('真实 fs 往返：目录建出来就是私有的（POSIX），删除只清自己的文件、目录留着', async () => {
    const root = await mkdtemp(join(tmpdir(), 'fleet-dispatch-'))
    const file = fleetDispatchPromptPath('T-8', root)
    try {
      await writeDispatchPromptFile(file, '正文一')
      const dirStat = await lstat(file.slice(0, file.lastIndexOf('/')))
      expect(dirStat.isDirectory()).toBe(true)
      if (POSIX_MODE) expect(dirStat.mode & 0o077).toBe(0)
      // 同一路径的第二轮派发（续跑/再答复）仍能走文件通道，正文不进命令行。
      await writeDispatchPromptFile(file, '正文二')
      expect(await readFile(file, 'utf8')).toBe('正文二')
      expect(await removeDispatchPromptFile(file)).toBe(true)
      await expect(readFile(file)).rejects.toThrow()
      expect((await lstat(file.slice(0, file.lastIndexOf('/')))).isDirectory()).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

/**
 * WP3.2（真机 T-37 的修法）：收尾指令在**插件自己组 prompt 的地方**注入，agent.prompt.before
 * 钩子只作兜底。三条验收：① 送出去的文本带标记且原文完整作前缀；② 任务行（= 库里的 tasks.prompt）
 * 一个字都不动；③ 幂等 + 32KB 尺寸护栏 + 续跑通道（answer/inject）不追加。
 */
describe('WP3.2 收尾指令：发送时刻注入（底座 A/B）', () => {
  const HEADLESS = { ...TASK, agentKind: 'qoder-cli' }

  it('applyFleetWrapUp：拼指令且原文作前缀；空串/已有标记/超限一律原样', () => {
    const hit = applyFleetWrapUp('修一下登录页')
    expect(hit).toMatchObject({ action: 'inject', reason: 'ok' })
    expect(hit.text.startsWith('修一下登录页')).toBe(true)
    expect(hit.text).toBe(`修一下登录页${FLEET_WRAP_UP_DIRECTIVE}`)
    // 幂等：再喂一次（调度器拼完 → runner 拼 → 钩子拼）不会长出第二份
    expect(applyFleetWrapUp(hit.text)).toEqual({
      action: 'none',
      reason: 'already',
      text: hit.text
    })
    expect(applyFleetWrapUp('').reason).toBe('empty')
    expect(applyFleetWrapUp(null).reason).toBe('empty')
    expect(applyFleetWrapUp(undefined).reason).toBe('empty')
    // 尺寸护栏：与 hooks 同口径（prompt + directive 超上限就不追加，绝不截断）
    const atLimit = 'x'.repeat(WRAP_UP_PROMPT_MAX_LENGTH - FLEET_WRAP_UP_DIRECTIVE.length)
    expect(applyFleetWrapUp(atLimit).action).toBe('inject')
    const over = 'x'.repeat(WRAP_UP_PROMPT_MAX_LENGTH - FLEET_WRAP_UP_DIRECTIVE.length + 1)
    const skipped = applyFleetWrapUp(over)
    expect(skipped).toEqual({ action: 'none', reason: 'size', text: over })
  })

  it('底座 A（TUI）：workspace.create 的 prompt 带标记、原文完整作前缀；任务行 prompt 未被改写', async () => {
    const host = fakeHost()
    const runner = createOrcaRunner(host, { store: fakeStore() })
    await runner.launch(TASK)
    const params = host.workspace.create.mock.calls[0][0]
    expect(params.prompt).toContain(FLEET_WRAP_UP_MARKER)
    expect(params.prompt.startsWith(TASK.prompt)).toBe(true)
    // 硬要求：库里 tasks.prompt 是用户原文（看板 / fleet.why / 审计都读它）。runner 拿到的就是
    // store 的行对象，原地写它等于落库——所以断言行本身没被改（连引用都没换）。
    expect(TASK.prompt).toBe('把登录页重构掉')
    expect(TASK.prompt).not.toContain(FLEET_WRAP_UP_MARKER)
  })

  it('底座 B（无头）：terminal.create 的命令行带标记、原文在内；任务行 prompt 未被改写', async () => {
    const host = fakeHost()
    host.workspace.create = vi.fn(async () => ({ workspaceId: 'identity:wh8' }))
    host.workspace.list = vi.fn(async () => ({ workspaces: [], truncated: false }))
    host.terminal.create = vi.fn(async () => ({ terminalId: 'term-h8' }))
    const task = { ...HEADLESS }
    const runner = createOrcaRunner(host, { store: fakeStore() })
    await runner.launch(task)
    const params = host.terminal.create.mock.calls[0][0]
    expect(params.command).toContain(FLEET_WRAP_UP_MARKER)
    expect(params.command).toContain(quoteHeadlessArg(`${task.prompt}${FLEET_WRAP_UP_DIRECTIVE}`))
    expect(task.prompt).toBe('把登录页重构掉')
    expect(task.prompt).not.toContain(FLEET_WRAP_UP_MARKER)
  })

  it('幂等：任务行里已有标记（调度器已拼过 / 钩子再来一遍）→ 只有一份标记', async () => {
    const already = { ...TASK, prompt: applyFleetWrapUp(TASK.prompt).text }
    expect(already.prompt.split(FLEET_WRAP_UP_MARKER).length - 1).toBe(1)
    const host = fakeHost()
    await createOrcaRunner(host, { store: fakeStore() }).launch(already)
    expect(host.workspace.create.mock.calls[0][0].prompt).toBe(already.prompt)

    const hHost = fakeHost()
    hHost.workspace.create = vi.fn(async () => ({ workspaceId: 'identity:wh8' }))
    hHost.workspace.list = vi.fn(async () => ({ workspaces: [], truncated: false }))
    hHost.terminal.create = vi.fn(async () => ({ terminalId: 'term-h8' }))
    await createOrcaRunner(hHost, { store: fakeStore() }).launch({
      ...HEADLESS,
      prompt: already.prompt
    })
    const command = hHost.terminal.create.mock.calls[0][0].command
    expect(command.split(FLEET_WRAP_UP_MARKER).length - 1).toBe(1)
  })

  it('尺寸护栏：TUI 接近 32KB 改为发前拒派（D58，旧行为「原样上送」= 宿主 invalid_params）；无头超 4096 仍截断（D15）', async () => {
    const huge = '长'.repeat(WRAP_UP_PROMPT_MAX_LENGTH)
    const host = fakeHost()
    const error = await createOrcaRunner(host, { store: fakeStore() })
      .launch({ ...TASK, prompt: huge })
      .catch((err) => err)
    // D58：32KiB 只是「要不要追加收尾指令」的软护栏，宿主对 prompt 字段的真实上限是 4096。
    // 这条正文裁到上限要扔掉 7/8，阶梯判不可用 → 拒派，绝不再把注定被宿主拒绝的 32768 字符递上去。
    expect(error).toBeInstanceOf(Error)
    expect(error.message).toMatch(/prompt 硬上限 4096/)
    expect(host.workspace.create).not.toHaveBeenCalled()

    const hHost = fakeHost()
    hHost.workspace.create = vi.fn(async () => ({ workspaceId: 'identity:wh8' }))
    hHost.workspace.list = vi.fn(async () => ({ workspaces: [], truncated: false }))
    hHost.terminal.create = vi.fn(async () => ({ terminalId: 'term-h8' }))
    await createOrcaRunner(hHost, { store: fakeStore() }).launch({ ...HEADLESS, prompt: huge })
    const command = hHost.terminal.create.mock.calls[0][0].command
    // D15：宿主 terminal.create 拒 command >4096；无头超长 prompt 不能原样上送，只能裁剪。
    expect(command.length).toBeLessThanOrEqual(HOST_TERMINAL_COMMAND_MAX)
    expect(command).not.toContain(FLEET_WRAP_UP_MARKER)
  })

  it('首轮 only：resume（答复/人工补充文本）两个底座都不追加收尾指令', async () => {
    // 底座 A：agent.resume 不带 prompt，答复经 terminal.sendText 原样注入
    const host = fakeHost()
    const store = fakeStore({
      'T-9': [
        {
          id: 1,
          taskId: 'T-9',
          kind: 'launched',
          payload: { runId: 'w1', paneKey: 'term-1', sessionId: 's1' }
        }
      ]
    })
    await createOrcaRunner(host, { store }).resume({ ...TASK }, { answer: '按方案二改即可' })
    expect(host.agent.resume.mock.calls[0][0].prompt).toBeUndefined()
    const sent = host.terminal.sendText.mock.calls[0][0]
    expect(sent.text).toBe('按方案二改即可')
    expect(sent.text).not.toContain(FLEET_WRAP_UP_MARKER)

    // 底座 B：无头续跑的新 prompt 是 task.text，不是 task.prompt，也不带收尾指令
    const hHost = fakeHost()
    hHost.terminal.create = vi.fn(async () => ({ terminalId: 'term-h9' }))
    const hStore = fakeStore({
      'T-8': [
        {
          id: 1,
          taskId: 'T-8',
          kind: 'launched',
          payload: { runId: 'w8', paneKey: 'term-8', sessionId: 's8' }
        }
      ]
    })
    await createOrcaRunner(hHost, { store: hStore }).resume(
      { ...HEADLESS, id: 'T-8', text: 'app.py 里没有 greet' },
      {}
    )
    const command = hHost.terminal.create.mock.calls[0][0].command
    expect(command).not.toContain(FLEET_WRAP_UP_MARKER)
    expect(command.endsWith(quoteHeadlessArg('app.py 里没有 greet'))).toBe(true)
    // task.prompt（库里的首轮原文）没被塞进续跑命令行——续跑用的是 text
    expect(command).not.toContain(TASK.prompt)
  })
})

/**
 * D15（T-54 真机）：宿主 terminal.create 拒绝 command >4096 字符
 * （invalid_params: command: Too big: expected string to have <=4096 characters）。
 * 护栏按「原样 → 去掉收尾指令 → 截断」降级，绝不能让 command 越界。
 */
describe('D15 terminal.create 命令长度护栏（qoder-cli 无头）', () => {
  const HEADLESS_TASK = { ...TASK, agentKind: 'qoder-cli' }
  // 命令 = CLI 前缀 + 引号(2) + prompt（这里的 prompt 无转义，overhead 恒定）。
  const OVERHEAD = buildHeadlessCommand({ ...HEADLESS_TASK, prompt: 'x' }).length - 1
  const rawAtTotal = (total) => 'a'.repeat(total - OVERHEAD - FLEET_WRAP_UP_DIRECTIVE.length)

  it('刚好 4096：照常注入收尾指令，命令长度正好 4096，不降级', () => {
    const raw = rawAtTotal(HOST_TERMINAL_COMMAND_MAX)
    const plan = planHeadlessDispatchPrompt({ ...HEADLESS_TASK, prompt: raw })
    expect(plan.reason).toBe('ok')
    expect(plan.prompt).toBe(raw + FLEET_WRAP_UP_DIRECTIVE)
    expect(plan.command.length).toBe(HOST_TERMINAL_COMMAND_MAX)
    expect(plan.commandLength).toBe(HOST_TERMINAL_COMMAND_MAX)
    expect(plan.removedWrapUp).toBe(false)
    expect(plan.truncatedChars).toBe(0)
  })

  it('4097：先去掉收尾指令，命令回到上限内，reason=command_limit', () => {
    const raw = rawAtTotal(HOST_TERMINAL_COMMAND_MAX + 1)
    const plan = planHeadlessDispatchPrompt({ ...HEADLESS_TASK, prompt: raw })
    expect(plan.reason).toBe('command_limit')
    expect(plan.removedWrapUp).toBe(true)
    expect(plan.prompt).toBe(raw)
    expect(plan.prompt).not.toContain(FLEET_WRAP_UP_MARKER)
    expect(plan.commandLength).toBe(HOST_TERMINAL_COMMAND_MAX + 1 - FLEET_WRAP_UP_DIRECTIVE.length)
    expect(plan.command.length).toBeLessThanOrEqual(HOST_TERMINAL_COMMAND_MAX)
    expect(plan.truncatedChars).toBe(0)
  })

  it('超长 prompt：去掉指令仍超限 → 截断到上限内并给出裁剪字符数', () => {
    const raw = 'b'.repeat(6000)
    const plan = planHeadlessDispatchPrompt({ ...HEADLESS_TASK, prompt: raw })
    expect(plan.reason).toBe('command_truncated')
    expect(plan.command.length).toBeLessThanOrEqual(HOST_TERMINAL_COMMAND_MAX)
    expect(plan.prompt).not.toContain(FLEET_WRAP_UP_MARKER)
    expect(raw.startsWith(plan.prompt)).toBe(true)
    expect(plan.truncatedChars).toBe(raw.length - plan.prompt.length)
    expect(plan.truncatedChars).toBeGreaterThan(0)
  })

  it('调度器已规划（wrapUpPrepared）→ runner 不二次注入，命令与规划完全一致', async () => {
    const raw = rawAtTotal(HOST_TERMINAL_COMMAND_MAX + 1)
    const plan = planHeadlessDispatchPrompt({ ...HEADLESS_TASK, prompt: raw })
    expect(plan.reason).toBe('command_limit')
    const host = fakeHost()
    host.workspace.create = vi.fn(async () => ({ workspaceId: 'identity:wh8' }))
    host.workspace.list = vi.fn(async () => ({ workspaces: [], truncated: false }))
    host.terminal.create = vi.fn(async () => ({ terminalId: 'term-h8' }))
    await createOrcaRunner(host, { store: fakeStore() }).launch({
      ...HEADLESS_TASK,
      prompt: plan.prompt,
      wrapUpPrepared: true
    })
    const command = host.terminal.create.mock.calls[0][0].command
    expect(command).toBe(plan.command)
    expect(command).not.toContain(FLEET_WRAP_UP_MARKER)
  })

  it('runner 真正交给 terminal.create 的命令在两种超限路径下都 ≤4096', async () => {
    const cases = [rawAtTotal(HOST_TERMINAL_COMMAND_MAX + 1), 'b'.repeat(6000)]
    for (const raw of cases) {
      const host = fakeHost()
      host.workspace.create = vi.fn(async () => ({ workspaceId: 'identity:wh8' }))
      host.workspace.list = vi.fn(async () => ({ workspaces: [], truncated: false }))
      host.terminal.create = vi.fn(async () => ({ terminalId: 'term-h8' }))
      await createOrcaRunner(host, { store: fakeStore() }).launch({ ...HEADLESS_TASK, prompt: raw })
      expect(host.terminal.create).toHaveBeenCalledTimes(1)
      expect(host.terminal.create.mock.calls[0][0].command.length).toBeLessThanOrEqual(
        HOST_TERMINAL_COMMAND_MAX
      )
    }
  })
})

/**
 * D82：无头**续跑**命令行的截断兜底。首轮派发有 D22c 文件通道（正文写进任务文件、命令行只剩指针
 * + --attachment），还能把整段人工答复内联进 command 的只剩 resume()——它不写文件。真机侧这条几乎
 * 进不去（answer 只吃 paused/failed，答复还得长过 4096 − 命令行开销 ≈ 3.96k 才开始截断），
 * 所以只能靠单测钉住：不截断的档位、截断后的字段口径、前缀语义、以及实测触发阈值。
 */
describe('D82 无头续跑命令行截断兜底（resume.command_truncated）', () => {
  const RESUME_SESSION_ID = 'sess-1'
  const RESUME_TASK = {
    id: 'T-8',
    agentKind: 'qoder-cli',
    sessionId: RESUME_SESSION_ID,
    workspaceId: 'identity:wh8',
    maxTurns: 12
  }
  // 续跑命令的固定开销 = 整条命令行减去一个字节的正文（CLI + 旗标 + --resume + 两侧引号）。
  // 按 runner 真正传给 fitPreparedHeadlessCommand 的同一份形状算；两种 shell 方言对纯字母正文都只
  // 加两个引号字符，所以这个开销跨平台一致，阈值才有可比性。
  const RESUME_COMMAND_OVERHEAD =
    buildHeadlessCommand({
      agentKind: RESUME_TASK.agentKind,
      maxTurns: RESUME_TASK.maxTurns,
      resumeSessionId: RESUME_SESSION_ID,
      prompt: 'x'
    }).length - 1

  const HEAD = 'HEAD-MARKER '
  const TAIL = ' TAIL-MARKER'
  /** 定长答复，首尾各带唯一标记：前缀断言要能区分「留头」与「留中段/尾巴」。 */
  const answerOfLength = (n) => `${HEAD}${'a'.repeat(n - HEAD.length - TAIL.length)}${TAIL}`

  async function resumeWithAnswer(answer) {
    const host = fakeHost()
    host.terminal.create = vi.fn(async () => ({ terminalId: 'term-h8' }))
    const store = fakeStore({})
    await createOrcaRunner(host, { store }).resume({ ...RESUME_TASK, text: answer })
    return {
      command: host.terminal.create.mock.calls[0][0].command,
      truncations: store.__audits().filter((e) => e.kind === 'resume.command_truncated')
    }
  }

  /** 把命令行末尾那段引号参数还原成正文（与 quoteHeadlessArg 同一套引号纪律）。 */
  function inlinePromptOf(command) {
    const query = command.slice(command.lastIndexOf(' -- ') + 4)
    return detectShellDialect() === 'powershell'
      ? query.slice(1, -1).replace(/''/g, "'")
      : query.slice(1, -1).replace(/\\(["\\`$])/g, '$1')
  }

  it('短答复续跑：命令行没超限，一条 resume.command_truncated 都不落，答复逐字送出', async () => {
    const answer = '按方案 B 继续，注意别动 migrations'
    const { command, truncations } = await resumeWithAnswer(answer)
    expect(truncations).toEqual([])
    expect(command.length).toBeLessThanOrEqual(HOST_TERMINAL_COMMAND_MAX)
    expect(inlinePromptOf(command)).toBe(answer)
  })

  it('长答复（20k）续跑：审计恰好一条，四个字段齐全且数值自洽', async () => {
    const answer = answerOfLength(20000)
    const { command, truncations } = await resumeWithAnswer(answer)
    expect(truncations).toHaveLength(1)
    const detail = truncations[0].detail
    expect(Object.keys(detail).sort()).toEqual([
      'commandLength',
      'rawLength',
      'sentLength',
      'taskId',
      'truncatedChars'
    ])
    expect(detail.taskId).toBe('T-8')
    // rawLength 记的是 pick() trim 之后的答复长度（此处正文无空白，等于原样长度）。
    expect(detail.rawLength).toBe(20000)
    expect(detail.sentLength).toBe(HOST_TERMINAL_COMMAND_MAX - RESUME_COMMAND_OVERHEAD)
    expect(detail.truncatedChars).toBe(detail.rawLength - detail.sentLength)
    expect(detail.commandLength).toBe(command.length)
    expect(detail.commandLength).toBe(HOST_TERMINAL_COMMAND_MAX)
  })

  it('截断后命令行 ≤ 上限、保留的是答复**前缀**，且 CLI 旗标一段不被切掉', async () => {
    const answer = answerOfLength(20000)
    const { command, truncations } = await resumeWithAnswer(answer)
    const { sentLength } = truncations[0].detail
    expect(command.length).toBeLessThanOrEqual(HOST_TERMINAL_COMMAND_MAX)
    const sent = inlinePromptOf(command)
    expect(sent).toBe(answer.slice(0, sentLength))
    expect(answer.startsWith(sent)).toBe(true)
    expect(command).toContain(HEAD)
    expect(command).not.toContain(TAIL)
    // 兜底只吃正文尾巴：接回同一会话的 --resume=<id>（D84 等号形式）与权限/模型/轮次旗标必须整段保住。
    expect(command).toContain(`--resume=${RESUME_SESSION_ID}`)
    expect(command).toContain('--print --output-format stream-json')
    expect(command).toContain(`-m ${DEFAULT_HEADLESS_MODEL}`)
    expect(command).toContain('--max-turns 12')
  })

  it('实测触发阈值：首个被截断的答复长度 = HOST_TERMINAL_COMMAND_MAX − 续跑命令开销 + 1', async () => {
    const truncates = async (n) =>
      (await resumeWithAnswer(answerOfLength(n))).truncations.length > 0
    // 命令长度随答复长度单调不减（正文纯字母、逐字扩张），故可二分。
    const lo0 = HEAD.length + TAIL.length + 1
    let lo = lo0
    let hi = 5000
    expect(await truncates(lo)).toBe(false)
    expect(await truncates(hi)).toBe(true)
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (await truncates(mid)) {
        hi = mid
      } else {
        lo = mid + 1
      }
    }
    const firstTruncating = lo
    expect(firstTruncating).toBe(HOST_TERMINAL_COMMAND_MAX - RESUME_COMMAND_OVERHEAD + 1)
    expect(await truncates(firstTruncating)).toBe(true)
    expect(await truncates(firstTruncating - 1)).toBe(false)
  })
})

/**
 * D31：尺寸护栏的存在理由是「逼近宿主提示词上限会让整次启动被拒」，这个前提只对**正文真的进
 * 命令行**的路径成立。D22c 文件通道把正文写进任务文件、命令行只剩指针 + --attachment（真机
 * commandLength 恒 282，与 promptLength 无关），所以超长简报在文件通道下必须照样带收尾指令；
 * 内联兜底与 hooks 那条路仍按 32KiB 拒绝追加（老行为逐字保住）。
 */
describe('D31 尺寸护栏只管正文进命令行的路径', () => {
  const overCap = 'x'.repeat(WRAP_UP_PROMPT_MAX_LENGTH - FLEET_WRAP_UP_DIRECTIVE.length + 1)

  it('applyFleetWrapUp：sizeGuard:false 时超长仍拼指令；缺省与 true 仍按 size 跳过', () => {
    // 新入参的默认值 = 旧语义（hooks 兜底 / TUI / 内联兜底三条旧调用路径不受影响）。
    expect(applyFleetWrapUp(overCap)).toEqual({
      action: 'none',
      reason: 'size',
      text: overCap
    })
    expect(applyFleetWrapUp(overCap, { sizeGuard: true }).reason).toBe('size')
    const fileChannel = applyFleetWrapUp(overCap, { sizeGuard: false })
    expect(fileChannel.action).toBe('inject')
    expect(fileChannel.text).toBe(`${overCap}${FLEET_WRAP_UP_DIRECTIVE}`)
    // 幂等纪律不因关掉护栏而松动：已有标记就是不再拼第二份
    expect(applyFleetWrapUp(fileChannel.text, { sizeGuard: false })).toEqual({
      action: 'none',
      reason: 'already',
      text: fileChannel.text
    })
    expect(
      applyFleetWrapUp(`${overCap}${FLEET_WRAP_UP_MARKER}尾巴`, { sizeGuard: false }).reason
    ).toBe('already')
  })

  it('hooks 那条路的 32KiB 口径不破：上限常量仍是 32 * 1024，且 applyFleetWrapUp 的默认参数就是它', () => {
    // fleet-hooks.mjs 的 FLEET_PROMPT_MAX_BYTES 未导出，钩子走自己那份同值常量与同一条算术
    // （fleet-hooks.mjs:653）；本文件这条镜像常量的数值与「缺省即带护栏」的判据一起锁住口径，
    // 任何一边改动都会让 fleet-hooks.test.mjs 的「超 32KB 原样放行」用例与本用例同时失败。
    expect(WRAP_UP_PROMPT_MAX_LENGTH).toBe(32 * 1024)
    expect(applyFleetWrapUp('x'.repeat(WRAP_UP_PROMPT_MAX_LENGTH)).reason).toBe('size')
    expect(
      applyFleetWrapUp('x'.repeat(WRAP_UP_PROMPT_MAX_LENGTH - FLEET_WRAP_UP_DIRECTIVE.length))
        .action
    ).toBe('inject')
  })

  it('内联兜底路径：runner 直发超长 prompt 仍不拼收尾指令，命令行守 4096', () => {
    const plan = planHeadlessDispatchPrompt({ ...TASK, agentKind: 'qoder-cli', prompt: overCap })
    expect(plan.prompt).not.toContain(FLEET_WRAP_UP_MARKER)
    expect(plan.command.length).toBeLessThanOrEqual(HOST_TERMINAL_COMMAND_MAX)
  })

  it('文件通道 + 超长 prompt：runner 拼出的仍是短指针命令，正文不进 argv', async () => {
    const host = fakeHost()
    host.workspace.create = vi.fn(async () => ({ workspaceId: 'identity:wh31' }))
    host.workspace.list = vi.fn(async () => ({ workspaces: [], truncated: false }))
    host.terminal.create = vi.fn(async () => ({ terminalId: 'term-h31' }))
    const promptFile = fleetDispatchPromptPath('T-31')
    const wrapped = applyFleetWrapUp(overCap, { sizeGuard: false })
    await createOrcaRunner(host, { store: fakeStore() }).launch({
      ...TASK,
      agentKind: 'qoder-cli',
      prompt: wrapped.text,
      promptFile,
      wrapUpPrepared: true
    })
    const command = host.terminal.create.mock.calls[0][0].command
    expect(command.length).toBeLessThan(1_000)
    expect(command).toContain(DISPATCH_PROMPT_ATTACHMENT_FLAG)
    expect(command).toContain(dispatchPointerText(promptFile))
    expect(command).not.toContain('xxxxx') // 正文一个字都不在命令行里
    // 收尾指令只活在文件里，命令行不重复携带（D22c 的解耦口径）
    expect(command).not.toContain(FLEET_WRAP_UP_MARKER)
  })
})

describe('无头 stream-json 解析（纯函数，实机待验证前的 fixture 覆盖）', () => {
  const newState = () => ({ pending: '', pendingLines: 0, seen: new Map() })

  it('classifyHeadlessEvent：assistant 文本/usage、result 汇总、其它类型丢弃，字段缺失不抛', () => {
    expect(
      classifyHeadlessEvent({
        type: 'assistant',
        message: {
          content: [{ type: 'text', text: '修好了' }],
          usage: { input_tokens: 100, output_tokens: 40 }
        }
      })
    ).toEqual({ kind: 'assistant', text: '修好了', usage: { inputTokens: 100, outputTokens: 40 } })
    expect(
      classifyHeadlessEvent({
        type: 'result',
        subtype: 'success',
        is_error: false,
        num_turns: 6,
        session_id: 'sess-1',
        usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 30 }
      })
    ).toEqual({
      kind: 'result',
      isError: false,
      numTurns: 6,
      tokens: 170,
      sessionId: 'sess-1',
      subtype: 'success'
    })
    expect(classifyHeadlessEvent({ type: 'result', is_error: true, num_turns: 'x' })).toEqual({
      kind: 'result',
      isError: true
    })
    expect(classifyHeadlessEvent({ type: 'system', subtype: 'init' })).toBeNull()
    expect(classifyHeadlessEvent({ type: 'stream_event' })).toBeNull()
    expect(classifyHeadlessEvent('noise')).toBeNull()
    expect(classifyHeadlessEvent(null)).toBeNull()
    expect(classifyHeadlessEvent([1, 2])).toBeNull()
    expect(classifyHeadlessEvent({ type: 'assistant', message: {} })).toEqual({ kind: 'assistant' })
    expect(
      classifyHeadlessEvent({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 't1' }] }
      })
    ).toEqual({ kind: 'assistant', toolCalls: [{ tool: 'unknown', toolUseId: 't1' }] })
  })

  it('D19：result 行原样带出 subtype/terminal_reason/error_code/errors（真机 T-65 形状）', () => {
    const line = JSON.stringify({
      type: 'result',
      subtype: 'error_max_turns',
      duration_ms: 23504,
      is_error: true,
      num_turns: 3,
      stop_reason: 'tool_use',
      errors: ['Reached maximum number of turns (3)', 42, ''],
      terminal_reason: 'max_turns',
      error_code: 47902,
      session_id: 'a2360ce8-b782-4020-85a3-068680ad012d'
    })
    expect(classifyHeadlessEvent(JSON.parse(line))).toEqual({
      kind: 'result',
      isError: true,
      numTurns: 3,
      sessionId: 'a2360ce8-b782-4020-85a3-068680ad012d',
      subtype: 'error_max_turns',
      terminal_reason: 'max_turns',
      error_code: '47902',
      errors: ['Reached maximum number of turns (3)']
    })
    // 缺失/类型不对一律省略，不抛。
    expect(classifyHeadlessEvent({ type: 'result', error_code: {} })).toEqual({
      kind: 'result'
    })

    // 收口前取证：只取最后一条 result（尾部噪声/折行都能容忍）。
    const lines = [
      'noise banner',
      JSON.stringify({ type: 'result', subtype: 'success', is_error: false }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }] } }),
      line
    ]
    const extracted = extractLastHeadlessResult(lines)
    expect(extracted).toMatchObject({
      kind: 'result',
      isError: true,
      subtype: 'error_max_turns',
      terminal_reason: 'max_turns',
      error_code: '47902'
    })
    expect(extractLastHeadlessResult(['noise', '{"type":"assistant"}'])).toBeNull()
    expect(extractLastHeadlessResult(null)).toBeNull()
  })

  it('D19：isHeadlessResultError 只认错误信号（is_error/subtype/terminal_reason），不误判成功', () => {
    expect(isHeadlessResultError({ isError: true })).toBe(true)
    expect(isHeadlessResultError({ subtype: 'error_max_turns' })).toBe(true)
    expect(isHeadlessResultError({ subtype: 'error_during_execution' })).toBe(true)
    expect(isHeadlessResultError({ terminal_reason: 'max_turns' })).toBe(true)
    expect(isHeadlessResultError({ terminal_reason: 'turn_limit' })).toBe(true)
    expect(isHeadlessResultError({ isError: false, subtype: 'success' })).toBe(false)
    expect(isHeadlessResultError({ terminal_reason: 'completed' })).toBe(false)
    expect(isHeadlessResultError({})).toBe(false)
    expect(isHeadlessResultError(null)).toBe(false)
  })

  it('classifyHeadlessEvent：tool_use 块归一化成 toolCalls（F-601 的 tool_call 事件源）', () => {
    // 文本与工具调用同块共存：两条都不能丢。
    expect(
      classifyHeadlessEvent({
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: '先看一眼' },
            { type: 'tool_use', id: 'call_1', name: 'Read', input: { file_path: 'a.ts' } },
            { type: 'tool_use', id: 'call_2', name: 'Bash', input: { command: 'ls' } },
            { type: 'thinking', thinking: '…' }
          ]
        }
      })
    ).toEqual({
      kind: 'assistant',
      text: '先看一眼',
      toolCalls: [
        { tool: 'Read', toolUseId: 'call_1' },
        { tool: 'Bash', toolUseId: 'call_2' }
      ]
    })
    // 纯文本 → 不带 toolCalls 键（不是空数组：桩化断言与去重 key 都按「省略」口径）；无 id 只留名字。
    expect(
      classifyHeadlessEvent({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'x' }] }
      })
    ).toEqual({
      kind: 'assistant',
      text: 'x'
    })
    expect(
      classifyHeadlessEvent({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'Grep' }] }
      })
    ).toEqual({ kind: 'assistant', toolCalls: [{ tool: 'Grep' }] })
    // tool_result（user 消息）不属于四类归一化事件，仍按噪声丢弃。
    expect(
      classifyHeadlessEvent({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'call_1' }] }
      })
    ).toBeNull()
  })

  it('parseHeadlessTerminalLines：含 toolCalls 的 assistant 事件按 key 去重，重复窗口不重复入账', () => {
    const state = newState()
    const line = JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'call_9', name: 'Bash' }] }
    })
    expect(parseHeadlessTerminalLines([line], state)).toEqual([
      { kind: 'assistant', toolCalls: [{ tool: 'Bash', toolUseId: 'call_9' }] }
    ])
    expect(parseHeadlessTerminalLines([line], state)).toEqual([])
  })

  it('parseHeadlessTerminalLines：逐行解析 + 噪声行丢弃 + 折行拼接 + 重复行去重', () => {
    const state = newState()
    const good1 = JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'a' }] }
    })
    const good2 = JSON.stringify({
      type: 'result',
      is_error: false,
      num_turns: 1,
      usage: { input_tokens: 1, output_tokens: 2 }
    })
    // 折行：把 good2 从中间撕开（terminal 软折行/截断的兜底）
    const mid = Math.floor(good2.length / 2)
    const lines = ['banner line', '> 提示符', good1, good2.slice(0, mid), good2.slice(mid)]
    expect(parseHeadlessTerminalLines(lines, state)).toHaveLength(2)
    // 同一窗口重读（terminal.read 无游标）：去重后无新事件，pending 已清空
    expect(parseHeadlessTerminalLines([good1, good2], state)).toHaveLength(0)
    expect(state.pending).toBe('')
  })

  it('parseHeadlessTerminalLines：未闭合 JSON 留在 pending，下一批拼上；折行超限丢弃不卡流', () => {
    const state = newState()
    const full = JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'text', text: '跨批' }] }
    })
    const first = parseHeadlessTerminalLines([full.slice(0, 10)], state)
    expect(first).toHaveLength(0)
    expect(state.pending).toBe(full.slice(0, 10))
    const second = parseHeadlessTerminalLines([full.slice(10)], state)
    expect(second).toHaveLength(1)
    expect(second[0]).toMatchObject({ kind: 'assistant', text: '跨批' })
    expect(state.pending).toBe('')

    // 折行超限：HEADLESS_MAX_PENDING_LINES 行后丢弃 pending，后续行照常解析
    const state2 = newState()
    const tail = JSON.stringify({ type: 'result', is_error: false })
    const lines = ['{', ...Array.from({ length: 300 }, (_, i) => `pad-${i}`), tail]
    const events = parseHeadlessTerminalLines(lines, state2)
    expect(events).toHaveLength(1)
    expect(events[0].kind).toBe('result')
    expect(state2.pending).toBe('')
  })

  it('parseHeadlessTerminalLines：非数组/非字符串行安全；已见事件不重复', () => {
    const state = newState()
    expect(parseHeadlessTerminalLines(undefined, state)).toEqual([])
    expect(parseHeadlessTerminalLines([null, 42, {}], state)).toEqual([])
    const a = JSON.stringify({ type: 'result', is_error: false, num_turns: 1 })
    const b = JSON.stringify({ type: 'result', is_error: false, num_turns: 2 })
    const c = JSON.stringify({ type: 'result', is_error: false, num_turns: 3 })
    expect(parseHeadlessTerminalLines([a, b, c], state)).toHaveLength(3)
    expect(parseHeadlessTerminalLines([a, b, c], state)).toHaveLength(0)
  })
})

describe('无头事件轮询 pollEvents（terminal.read → 解析，状态跨 poll 保持）', () => {
  function pollingHost({ readSupported = true } = {}) {
    const host = fakeHost()
    host.has = (method) => (method === 'terminal.read' ? readSupported : true)
    host.terminal.read = vi.fn(async () => ({
      lines: [
        JSON.stringify({
          type: 'assistant',
          message: { content: [{ type: 'text', text: '进展' }] }
        })
      ],
      truncated: false
    }))
    return host
  }

  function storeWithTasks({ rows, eventsByTask = {} }) {
    return {
      async listTasks(filter = {}) {
        return rows
          .filter((t) => !filter.status || t.status === filter.status)
          .map((t) => ({ ...t }))
      },
      async listEvents(taskId) {
        return eventsByTask[taskId] ?? []
      }
    }
  }

  it('只轮询 running 的无头任务；无 terminal.read 支持时返回 []', async () => {
    const host = pollingHost()
    const store = storeWithTasks({
      rows: [
        { id: 'T-8', agentKind: 'qoder-cli', status: 'running' },
        { id: 'T-9', agentKind: 'qoder', status: 'running' },
        { id: 'T-10', agentKind: 'qoder-cli', status: 'wait_review' }
      ],
      eventsByTask: {
        'T-8': [
          {
            id: 1,
            taskId: 'T-8',
            kind: 'launched',
            payload: { runId: 'w8', paneKey: 't8' },
            at: 'x'
          }
        ],
        'T-9': [
          {
            id: 2,
            taskId: 'T-9',
            kind: 'launched',
            payload: { runId: 'w9', paneKey: 't9' },
            at: 'x'
          }
        ]
      }
    })
    const runner = createOrcaRunner(host, { store })
    const batches = await runner.pollEvents()
    expect(batches).toEqual([
      { taskId: 'T-8', events: [expect.objectContaining({ kind: 'assistant', text: '进展' })] }
    ])
    expect(host.terminal.read).toHaveBeenCalledTimes(1)
    expect(host.terminal.read).toHaveBeenCalledWith({ terminalId: 't8', maxLines: 800 })

    // host 不支持 terminal.read（host.has=false）
    const hostNo = pollingHost({ readSupported: false })
    const runnerNo = createOrcaRunner(hostNo, { store })
    await expect(runnerNo.pollEvents()).resolves.toEqual([])
    expect(hostNo.terminal.read).not.toHaveBeenCalled()
  })

  it('同一窗口重复读 → 去重；终端读取抛错跳过该任务；时间线缺 launched 跳过', async () => {
    const host = pollingHost()
    const store = storeWithTasks({
      rows: [
        { id: 'T-8', agentKind: 'qoder-cli', status: 'running' },
        { id: 'T-11', agentKind: 'qoder-cli', status: 'running' }
      ],
      eventsByTask: {
        'T-8': [
          {
            id: 1,
            taskId: 'T-8',
            kind: 'launched',
            payload: { runId: 'w8', paneKey: 't8' },
            at: 'x'
          }
        ]
        // T-11 没有 launched 记录
      }
    })
    const runner = createOrcaRunner(host, { store })
    expect(await runner.pollEvents()).toHaveLength(1)
    expect(await runner.pollEvents()).toHaveLength(0) // 去重后无新事件
    expect(host.terminal.read).toHaveBeenCalledTimes(2) // 每轮仍读，只是解析结果为空

    // 终端读取抛错：不拖垮其它任务
    const hostBoom = pollingHost()
    hostBoom.terminal.read = vi.fn(async ({ terminalId }) => {
      if (terminalId === 't8') throw new Error('terminal gone')
      return {
        lines: [JSON.stringify({ type: 'result', is_error: false, num_turns: 2 })],
        truncated: false
      }
    })
    const store2 = storeWithTasks({
      rows: [
        { id: 'T-8', agentKind: 'qoder-cli', status: 'running' },
        { id: 'T-12', agentKind: 'qoder-cli', status: 'running' }
      ],
      eventsByTask: {
        'T-8': [
          {
            id: 1,
            taskId: 'T-8',
            kind: 'launched',
            payload: { runId: 'w8', paneKey: 't8' },
            at: 'x'
          }
        ],
        'T-12': [
          {
            id: 2,
            taskId: 'T-12',
            kind: 'launched',
            payload: { runId: 'w12', paneKey: 't12' },
            at: 'x'
          }
        ]
      }
    })
    const runnerBoom = createOrcaRunner(hostBoom, { store: store2 })
    const batches = await runnerBoom.pollEvents()
    expect(batches).toEqual([
      { taskId: 'T-12', events: [expect.objectContaining({ kind: 'result', numTurns: 2 })] }
    ])
  })

  /**
   * 5.3（CodeRabbit 5020704421）：terminal.read 每轮从尾部重读整个窗口，上一轮留在 state.pending
   * 的半行属于**上一次**快照。不清零就会「旧半行 + 新完整行」拼成非法 JSON，整条事件被拖没——
   * 与 pollTaskEvents 的 D24 处理同一条不变量。
   */
  it('5.3 上一轮的折行残片不串进本轮重读（两次 tail 重读结果稳定）', async () => {
    const line = (text) =>
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
    const first = line('甲')
    const second = line('乙')
    const cut = Math.floor(second.length / 2)
    const host = fakeHost()
    let tick = 0
    host.terminal.read = vi.fn(async () => ({
      lines: tick === 0 ? [first, second.slice(0, cut)] : [first, second],
      truncated: false
    }))
    const store = storeWithTasks({
      rows: [{ id: 'T-8', agentKind: 'qoder-cli', status: 'running' }],
      eventsByTask: { 'T-8': [{ kind: 'launched', payload: { runId: 'w8', paneKey: 't8' }, at: 'x' }] }
    })
    const runner = createOrcaRunner(host, { store })

    const round1 = await runner.pollEvents()
    expect(round1).toEqual([
      { taskId: 'T-8', events: [expect.objectContaining({ kind: 'assistant', text: '甲' })] }
    ])
    tick = 1
    const round2 = await runner.pollEvents()
    // 残片若不清零：pending(半个乙) + 甲 → 非法，pending + 乙 → 仍非法，这一轮就什么都出不来。
    expect(round2).toEqual([
      { taskId: 'T-8', events: [expect.objectContaining({ kind: 'assistant', text: '乙' })] }
    ])
    // 再重读同一窗口（第三次）也不该把「乙」再吐一遍——去重窗口跨轮仍有效。
    expect(await runner.pollEvents()).toEqual([])
  })

  it('5.3 单次 read 内部的折行重建保留：拆成两行的同一条 JSON 仍解析为一条事件', async () => {
    const payload = JSON.stringify({
      type: 'result',
      is_error: false,
      num_turns: 3,
      session_id: 'sess-fold'
    })
    const cut = Math.floor(payload.length / 2)
    const host = fakeHost()
    host.terminal.read = vi.fn(async () => ({ lines: [payload.slice(0, cut), payload.slice(cut)] }))
    const store = storeWithTasks({
      rows: [{ id: 'T-8', agentKind: 'qoder-cli', status: 'running' }],
      eventsByTask: { 'T-8': [{ kind: 'launched', payload: { runId: 'w8', paneKey: 't8' }, at: 'x' }] }
    })
    const batches = await createOrcaRunner(host, { store }).pollEvents()
    expect(batches).toEqual([
      { taskId: 'T-8', events: [expect.objectContaining({ kind: 'result', numTurns: 3 })] }
    ])
  })
})

/**
 * D24：收口前取证判定（complete / partial / absent）+ 单任务收口前补读（不限 running）。
 */
/**
 * D84：续跑会话核对 + terminal.read 失败上账 + 判死候选。真机 T-126 的两宗罪——
 * ① EV 8590 锚点 e3be3c5b、EV 8591 补成尸体 b05cc603（0 turn、18 行日志）；
 * ② 之后 40 分钟 terminal.read 每轮抛错被 `catch { continue }` 静默吞掉，看板只有一个 running。
 */
describe('D84 续跑会话锚点与终端失联可见性', () => {
  const ANCHOR = 'e3be3c5b-0000-4000-8000-000000000001'
  const CORPSE = 'b05cc603-0000-4000-8000-000000000002'

  function d84Host(lines) {
    const host = fakeHost()
    host.terminal.read = vi.fn(async () => ({ lines: [...lines], truncated: false }))
    return host
  }

  function d84Store({ rows, eventsByTask }) {
    const audits = []
    return {
      __audits: () => [...audits],
      async appendAudit(kind, detail) {
        audits.push({ kind, detail })
      },
      async listTasks(filter = {}) {
        return rows
          .filter((t) => !filter.status || t.status === filter.status)
          .map((t) => ({ ...t }))
      },
      async listEvents(taskId) {
        return eventsByTask[taskId] ?? []
      }
    }
  }

  /** 一条 launched 的跨 poll 骨架（续跑轮带 D84 的 resumed 标记，见 runner-contract 文件头）。 */
  const launchedEvent = (payload) => ({
    id: 1,
    taskId: 'T-8',
    kind: 'launched',
    payload: { runId: 'w8', paneKey: 't8', ...payload },
    at: 'x'
  })
  const RUNNING = [{ id: 'T-8', agentKind: 'qoder-cli', status: 'running' }]
  const resultLine = (sessionId, numTurns = 1) =>
    JSON.stringify({ type: 'result', is_error: false, num_turns: numTurns, session_id: sessionId })

  it('judgeObservedSession：五种关系各就各位（首轮补记不误判、续跑换会话才算丢）', () => {
    // ignore：观测值为空——首轮事件流里还没有会话，没有任何可比的东西。
    expect(judgeObservedSession({ sessionId: null, resumed: true }, undefined)).toEqual({
      action: 'ignore',
      anchorSessionId: null,
      observedSessionId: null
    })
    expect(judgeObservedSession({ sessionId: ANCHOR }, '   ').action).toBe('ignore')
    // same：接上了原会话（F-206 的验收形状）。
    expect(judgeObservedSession({ sessionId: ANCHOR, resumed: true }, ANCHOR)).toEqual({
      action: 'same',
      anchorSessionId: ANCHOR,
      observedSessionId: ANCHOR
    })
    // fill：锚点还没有会话 id（无头首轮 launched 的 sessionId 恒为 null）→ 合法首次补记。
    expect(judgeObservedSession({ sessionId: null }, CORPSE)).toEqual({
      action: 'fill',
      anchorSessionId: null,
      observedSessionId: CORPSE
    })
    // displaced：锚点已写定（首轮补记完成）之后又观测到别的 id = 同一次 qodercli 运行的
    // 外层进程级会话（真机 T-135：702a39e1 被 9a697ada 顶掉，审计 §48.31）。锚点单向化：
    // 只记录、不覆盖，所以绝不是 fill（fill 会把它写进时间线当下一轮锚点）。
    expect(judgeObservedSession({ sessionId: ANCHOR }, CORPSE)).toEqual({
      action: 'displaced',
      anchorSessionId: ANCHOR,
      observedSessionId: CORPSE
    })
    expect(judgeObservedSession({ sessionId: ANCHOR, resumed: false }, CORPSE).action).toBe(
      'displaced'
    )
    // lost：续跑轮 + 锚点有会话 + 观测值不同（EV 8591 那一幕）。
    expect(judgeObservedSession({ sessionId: ANCHOR, resumed: true }, CORPSE)).toEqual({
      action: 'lost',
      anchorSessionId: ANCHOR,
      observedSessionId: CORPSE
    })
    // 脏锚点形状（非字符串）也不能被误判成 lost。
    expect(judgeObservedSession({ sessionId: 7, resumed: true }, CORPSE).action).toBe('fill')
  })

  it('enforceSessionAnchor：丢的会话摘掉 sessionId、留 observedSessionId，其余事件原样通过', () => {
    const anchor = { sessionId: ANCHOR, resumed: true }
    const assistant = { kind: 'assistant', text: '进展' }
    const corpse = { kind: 'result', sessionId: CORPSE, numTurns: 0 }
    const out = enforceSessionAnchor([assistant, corpse], anchor)
    expect(out.lost).toEqual({ oldSessionId: ANCHOR, newSessionId: CORPSE })
    expect(out.events[0]).toBe(assistant) // 无会话 id 的事件原样（同一引用）
    expect(out.events[1]).toEqual({
      kind: 'result',
      numTurns: 0,
      observedSessionId: CORPSE,
      sessionLost: true
    })
    expect(out.events[1].sessionId).toBeUndefined()
    // 锚点一致 / 首轮补记：不判丢、不改事件。
    const same = enforceSessionAnchor([{ kind: 'result', sessionId: ANCHOR }], anchor)
    expect(same.lost).toBeNull()
    expect(same.events[0].sessionId).toBe(ANCHOR)
    const firstRound = enforceSessionAnchor([{ kind: 'result', sessionId: CORPSE }], {
      sessionId: null,
      resumed: undefined
    })
    expect(firstRound.lost).toBeNull()
    expect(firstRound.events[0].sessionId).toBe(CORPSE)
    // 空/脏入参不炸。
    expect(enforceSessionAnchor(null, anchor)).toEqual({
      events: [],
      lost: null,
      displaced: null
    })
    expect(enforceSessionAnchor([], null)).toEqual({ events: [], lost: null, displaced: null })
    // displaced（首轮锚点写定后的第二个会话 id）：同样摘掉 sessionId、只留观测值。
    const displaced = enforceSessionAnchor([{ kind: 'result', sessionId: CORPSE }], {
      sessionId: ANCHOR
    })
    expect(displaced.lost).toBeNull()
    expect(displaced.displaced).toEqual({ oldSessionId: ANCHOR, newSessionId: CORPSE })
    expect(displaced.events[0]).toEqual({
      kind: 'result',
      observedSessionId: CORPSE,
      sessionDisplaced: true
    })
    expect(displaced.events[0].sessionId).toBeUndefined()
  })

  it('pollEvents：续跑轮观测到别的会话 → 落 resume.session_lost（old/new/paneKey）且同组合只落一次', async () => {
    const lines = [resultLine(CORPSE, 1)]
    const host = d84Host(lines)
    const store = d84Store({
      rows: RUNNING,
      eventsByTask: { 'T-8': [launchedEvent({ sessionId: ANCHOR, resumed: true })] }
    })
    const runner = createOrcaRunner(host, { store })
    const [batch] = await runner.pollEvents()
    expect(batch.taskId).toBe('T-8')
    // 事件里**没有** sessionId：调度器的 captureHeadlessSessionId 因此没机会把尸体补成下一轮锚点。
    expect(batch.events[0].sessionId).toBeUndefined()
    expect(batch.events[0]).toMatchObject({ kind: 'result', observedSessionId: CORPSE })
    const lost = store.__audits().filter((e) => e.kind === SESSION_LOST_AUDIT_KIND)
    expect(lost).toEqual([
      {
        kind: SESSION_LOST_AUDIT_KIND,
        detail: { taskId: 'T-8', oldSessionId: ANCHOR, newSessionId: CORPSE, paneKey: 't8' }
      }
    ])
    // 同一对 (old,new) 再观测一次（换个 num_turns 让它成为新事件）不重复刷审计。
    lines[0] = resultLine(CORPSE, 2)
    await runner.pollEvents()
    expect(store.__audits().filter((e) => e.kind === SESSION_LOST_AUDIT_KIND)).toHaveLength(1)
  })

  it('pollEvents：首轮 launched（无 resumed）补记会话不误判，一条审计都不落', async () => {
    const host = d84Host([resultLine(CORPSE)])
    const store = d84Store({ rows: RUNNING, eventsByTask: { 'T-8': [launchedEvent({})] } })
    const [batch] = await createOrcaRunner(host, { store }).pollEvents()
    expect(batch.events[0].sessionId).toBe(CORPSE)
    expect(store.__audits()).toEqual([])
  })

  it('pollEvents：锚点写定后又观测到别的会话 → session.displaced 只落一次，锚点不被顶掉', async () => {
    // 真机 T-135：锚点 sess-inner 已补进 launched，进程退出那一刻的 done/result 带外层
    // 进程级 id（projects 下没有它的 transcript）。第二道闸必须只记录、不覆盖（审计 §48.31）。
    const lines = [resultLine(CORPSE, 1)]
    const host = d84Host(lines)
    const timeline = [launchedEvent({ sessionId: ANCHOR })]
    const store = d84Store({ rows: RUNNING, eventsByTask: { 'T-8': timeline } })
    const runner = createOrcaRunner(host, { store })
    const [batch] = await runner.pollEvents()
    // 事件不带 sessionId → 调度器/runner 都没机会把它写成下一轮锚点。
    expect(batch.events[0].sessionId).toBeUndefined()
    expect(batch.events[0]).toMatchObject({ observedSessionId: CORPSE, sessionDisplaced: true })
    expect(store.__audits()).toEqual([
      {
        kind: SESSION_DISPLACED_AUDIT_KIND,
        detail: { taskId: 'T-8', oldSessionId: ANCHOR, newSessionId: CORPSE, paneKey: 't8' }
      }
    ])
    // 同一对 (anchor, observed) 再观测一次（换个 num_turns 成为新事件）不重复刷审计。
    lines[0] = resultLine(CORPSE, 2)
    const [again] = await runner.pollEvents()
    expect(store.__audits().filter((e) => e.kind === SESSION_DISPLACED_AUDIT_KIND)).toHaveLength(1)
    // 锚点仍然是第一个 id：runner 只读时间线，那条 launched 的 payload 一个字都没动。
    expect(again.events[0].sessionId).toBeUndefined()
    expect(timeline).toHaveLength(1)
    expect(timeline[0].payload.sessionId).toBe(ANCHOR)
  })

  it('pollTaskEvents 同口径：单任务补读也不把尸体会话回流成锚点', async () => {
    const host = d84Host([resultLine(CORPSE)])
    const store = d84Store({
      rows: RUNNING,
      eventsByTask: { 'T-8': [launchedEvent({ sessionId: ANCHOR, resumed: true })] }
    })
    const out = await createOrcaRunner(host, { store }).pollTaskEvents('T-8')
    expect(out.events[0].sessionId).toBeUndefined()
    expect(out.events[0]).toMatchObject({ observedSessionId: CORPSE })
    expect(store.__audits().map((e) => e.kind)).toContain(SESSION_LOST_AUDIT_KIND)
  })

  it('terminal.read 连续失败上账：首次与达阈值各一条、中间不刷、读到即归零', async () => {
    const host = fakeHost()
    let failing = true
    host.terminal.read = vi.fn(async () => {
      if (failing) throw new Error('terminal.read: 终端不存在 term_54c693fc')
      return { lines: [], truncated: false }
    })
    const store = d84Store({
      rows: RUNNING,
      eventsByTask: { 'T-8': [launchedEvent({ sessionId: ANCHOR, resumed: true })] }
    })
    const runner = createOrcaRunner(host, { store })
    const kinds = () => store.__audits().map((e) => `${e.kind}:${e.detail.consecutive}`)
    const ticks = TERMINAL_GONE_TICK_THRESHOLD
    for (let i = 0; i < ticks - 1; i += 1) await runner.pollEvents()
    // 只有首次那条：中间 tick 不刷审计（真机每 tick 一条会把 audit 表打成噪声）。
    expect(kinds()).toEqual([`${TERMINAL_READ_FAILURE_AUDIT_KIND}:1`])
    await runner.pollEvents() // 第 ticks 次：达阈值
    expect(kinds()).toEqual([
      `${TERMINAL_READ_FAILURE_AUDIT_KIND}:1`,
      `${TERMINAL_READ_UNREACHABLE_AUDIT_KIND}:${ticks}`
    ])
    await runner.pollEvents()
    await runner.pollEvents()
    expect(kinds()).toHaveLength(2) // 过了阈值不再累加记账
    const detail = store.__audits()[1].detail
    expect(detail).toMatchObject({
      taskId: 'T-8',
      paneKey: 't8',
      tickThreshold: ticks,
      message: 'terminal.read: 终端不存在 term_54c693fc'
    })
    // 读到一次 → 归零；再断一轮重新从「首次」计起（瞬态抖动不可能凑够连续阈值）。
    failing = false
    await runner.pollEvents()
    failing = true
    await runner.pollEvents()
    expect(kinds()).toEqual([
      `${TERMINAL_READ_FAILURE_AUDIT_KIND}:1`,
      `${TERMINAL_READ_UNREACHABLE_AUDIT_KIND}:${ticks}`,
      `${TERMINAL_READ_FAILURE_AUDIT_KIND}:1`
    ])
  })

  it('pollGoneTerminals：连续到阈值 + launched 之后零 agent 事件才是候选', async () => {
    const host = fakeHost()
    host.terminal.read = vi.fn(async () => {
      throw new Error('terminal gone')
    })
    const eventsByTask = { 'T-8': [launchedEvent({ sessionId: ANCHOR, resumed: true })] }
    const store = d84Store({ rows: RUNNING, eventsByTask })
    const runner = createOrcaRunner(host, { store })
    const ticks = TERMINAL_GONE_TICK_THRESHOLD
    for (let i = 0; i < ticks - 1; i += 1) await runner.pollEvents()
    expect(await runner.pollGoneTerminals()).toEqual([]) // 差一个 tick 不判死
    await runner.pollEvents()
    expect(await runner.pollGoneTerminals()).toEqual([
      {
        taskId: 'T-8',
        paneKey: 't8',
        consecutiveReadFailures: ticks,
        tickThreshold: ticks
      }
    ])
    // 别的通道还在送东西（launch 之后有 headless_output）⇒ 进程活着，只是终端句柄没了，不判死。
    eventsByTask['T-8'].push({
      id: 2,
      taskId: 'T-8',
      kind: 'headless_output',
      payload: { text: '还在跑' },
      at: 'y'
    })
    expect(await runner.pollGoneTerminals()).toEqual([])
    eventsByTask['T-8'].splice(1, 1)
    // 没有 paneKey 的 launched（派发没落库）归 reapLaunchOrphans 管，不抢。
    eventsByTask['T-8'] = [{ id: 1, taskId: 'T-8', kind: 'launched', payload: {}, at: 'x' }]
    expect(await runner.pollGoneTerminals()).toEqual([])
    // 探针不依赖 store.listEvents 之外的写通道：全程零 appendAudit 之外的记账。
    expect(store.__audits().length).toBeGreaterThan(0)
  })

  it('pollGoneTerminals：非无头任务 / 时间线读不到 / 无 running 任务一律返回 []', async () => {
    const host = fakeHost()
    host.terminal.read = vi.fn(async () => {
      throw new Error('boom')
    })
    const ticks = TERMINAL_GONE_TICK_THRESHOLD
    const tui = d84Store({
      rows: [{ id: 'T-9', agentKind: 'qoder', status: 'running' }],
      eventsByTask: { 'T-9': [launchedEvent({ paneKey: 't9' })] }
    })
    const tuiRunner = createOrcaRunner(host, { store: tui })
    for (let i = 0; i < ticks; i += 1) await tuiRunner.pollEvents()
    expect(await tuiRunner.pollGoneTerminals()).toEqual([])

    const broken = {
      async listTasks() {
        return RUNNING.map((t) => ({ ...t }))
      },
      async listEvents() {
        throw new Error('store 抖动')
      },
      async appendAudit() {}
    }
    const brokenRunner = createOrcaRunner(d84Host([]), { store: broken })
    for (let i = 0; i < ticks; i += 1) await brokenRunner.pollEvents()
    expect(await brokenRunner.pollGoneTerminals()).toEqual([])
    await expect(
      createOrcaRunner(host, {
        store: {
          async listEvents() {
            return []
          }
        }
      }).pollGoneTerminals()
    ).resolves.toEqual([])
  })
})

/**
 * D86（审计 §48.31 的处置面）：一次 qodercli 运行挂两个会话 id，外层进程级那个在
 * `~/.qoder/projects/<projectKey>/` 下**根本没有 transcript**。拿它发 `--resume=` 只会得到
 * 一个 97ms 干净退出、0 turn 的进程（真机 T-135 的 10:38:01→10:38:02）。所以发命令之前
 * 先正向核验磁盘证据，核验不过就不发，让调度器回退全量重派。
 */
describe('D86 续跑可续性正向校验（锚点会话有没有 transcript）', () => {
  const WORKTREE = 'C:\\Users\\Admin\\orca\\workspaces\\orca-fleet-console\\agent-T-135'
  const PROJECT_KEY = 'C--Users-Admin-orca-workspaces-orca-fleet-console-agent-T-135'
  const HOME = 'C:\\Users\\Admin'
  const SESSION = '702a39e1-1111-2222-3333-444455556666'
  // 探针的 stat 会打到这三条路径上（projects 根 → projectKey 目录 → transcript 文件），
  // 假 fs 必须按路径区分：把三条混成一个答案就等于放弃「目录缺席」这条判据（见 D86 方案漂移守卫）。
  const PROJECTS_ROOT = join(HOME, '.qoder', 'projects')
  const PROJECT_DIR = join(PROJECTS_ROOT, PROJECT_KEY)
  const TRANSCRIPT = join(PROJECT_DIR, `${SESSION}.jsonl`)

  /**
   * 只认列出来的路径的假 fs：未列出的路径 stat 抛 ENOENT，列出的按给定 size 返回。
   * @param {Record<string, number>} files
   */
  function fsTree(files) {
    return {
      async stat(target) {
        if (!Object.prototype.hasOwnProperty.call(files, target)) {
          throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' })
        }
        return { size: files[target] }
      }
    }
  }

  it('headlessProjectKey / headlessTranscriptPath：盘符冒号与两种斜杠一律换成 -', () => {
    expect(headlessProjectKey(WORKTREE)).toBe(PROJECT_KEY)
    expect(headlessProjectKey('C:/Users/Admin/wt/x')).toBe('C--Users-Admin-wt-x')
    // 末尾斜杠不参与替换（真机传进来的路径可能带）
    expect(headlessProjectKey('C:\\wt\\agent-T-1\\')).toBe('C--wt-agent-T-1')
    expect(headlessProjectKey('  ')).toBeNull()
    expect(headlessProjectKey(null)).toBeNull()
    expect(
      headlessTranscriptPath({ sessionId: SESSION, worktreePath: WORKTREE, homeDir: HOME })
    ).toBe(`${HOME}\\.qoder\\projects\\${PROJECT_KEY}\\${SESSION}.jsonl`)
    // 脏 sessionId 绝不能当路径片段拼进 fs
    expect(
      headlessTranscriptPath({ sessionId: '../evil', worktreePath: WORKTREE, homeDir: HOME })
    ).toBeNull()
    expect(
      headlessTranscriptPath({ sessionId: '', worktreePath: WORKTREE, homeDir: HOME })
    ).toBeNull()
    expect(
      headlessTranscriptPath({ sessionId: SESSION, worktreePath: null, homeDir: HOME })
    ).toBeNull()
  })

  it('probeHeadlessTranscript：存在且有字节 = resumable；0 字节 / 不存在 = absent；拿不到路径 = unverifiable', async () => {
    // 两级目录恒在（本用例只管**文件**层的答案）——目录缺席的形状另有一条用例钉，见下。
    const fsOf = (stats, code) => ({
      async stat(target) {
        if (code && target === TRANSCRIPT) {
          throw Object.assign(new Error('stat'), { code })
        }
        return target === TRANSCRIPT ? stats : { size: 4096 }
      }
    })
    const base = { worktreePath: WORKTREE, sessionId: SESSION, homeDir: HOME }
    expect(await probeHeadlessTranscript({ ...base, fs: fsOf({ size: 4096 }) })).toMatchObject({
      status: 'resumable',
      bytes: 4096,
      reason: 'ok'
    })
    // 真机那个外层进程级 id 的形状：文件压根不存在
    expect(await probeHeadlessTranscript({ ...base, fs: fsOf(null, 'ENOENT') })).toMatchObject({
      status: 'absent',
      bytes: 0,
      reason: 'no_such_file'
    })
    expect(await probeHeadlessTranscript({ ...base, fs: fsOf({ size: 0 }) })).toMatchObject({
      status: 'absent',
      reason: 'empty_transcript'
    })
    expect(await probeHeadlessTranscript({ ...base, fs: fsOf(null, 'EPERM') })).toMatchObject({
      status: 'unverifiable',
      reason: 'stat_eperm'
    })
    // 没有 worktreePath（老任务/迁移数据）→ 没有证据，不改判（调用方照常发续跑）
    const unverifiable = await probeHeadlessTranscript({
      ...base,
      worktreePath: null,
      fs: fsOf({ size: 1 })
    })
    expect(unverifiable).toMatchObject({
      status: 'unverifiable',
      path: null,
      reason: 'transcript_path_unknown'
    })
  })

  /**
   * D86 方案漂移守卫钉住的方向：projectKey 是插件**重写**的宿主 slug 规则（`headlessProjectKey`），
   * 宿主改目录命名后若按 absent 处理，探针就会对所有会话一致地退化成全量重派（贵，且没人察觉原因）。
   * 判据顺序 = 「projects 根 → projectKey 目录 → transcript 文件」，前两级开不动一律 unverifiable：
   * (a) projects 根不在（宿主挪了落盘位置）/ (b) 该 projectKey 目录不在（slug 规则变了）/
   * (c) 两级目录看得见、只有这一个 session 文件不在 → absent / (d) 文件在且非空 → resumable。
   * @param {Record<string, number>} files 看得见的路径 → stat().size
   */
  const probeWith = (files) =>
    probeHeadlessTranscript({
      worktreePath: WORKTREE,
      sessionId: SESSION,
      homeDir: HOME,
      fs: fsTree(files)
    })

  it('探针 (a) projects 根目录缺席 → unverifiable（没有证据），不是 absent', async () => {
    expect(await probeWith({})).toMatchObject({
      status: 'unverifiable',
      reason: 'projects_layout_unknown',
      bytes: null,
      // path 仍然回报：审计要能说清「我 stat 了哪里」
      path: TRANSCRIPT
    })
  })

  it('探针 (b) projectKey 目录缺席 → unverifiable：我们对宿主布局的理解可能已失效', async () => {
    expect(await probeWith({ [PROJECTS_ROOT]: 4096 })).toMatchObject({
      status: 'unverifiable',
      reason: 'project_dir_unknown',
      bytes: null
    })
  })

  it('探针 (c) 目录看得见、session 文件不在 → absent（这才是「证据表明没有」）', async () => {
    expect(await probeWith({ [PROJECTS_ROOT]: 4096, [PROJECT_DIR]: 4096 })).toMatchObject({
      status: 'absent',
      bytes: 0,
      reason: 'no_such_file'
    })
  })

  it('探针 (d) transcript 在且有字节 → resumable', async () => {
    expect(
      await probeWith({ [PROJECTS_ROOT]: 4096, [PROJECT_DIR]: 4096, [TRANSCRIPT]: 30_720 })
    ).toMatchObject({ status: 'resumable', bytes: 30_720, reason: 'ok' })
  })

  it('runner.resume：宿主目录缺席只落审计、照发 --resume（方案漂移不得把续跑打成全量重派）', async () => {
    const host = fakeHost()
    host.terminal.create = vi.fn(async () => ({ terminalId: 'term-drift' }))
    const store = fakeStore(
      {
        'T-9': [
          {
            id: 1,
            taskId: 'T-9',
            kind: 'launched',
            payload: {
              runId: 'identity:wh9',
              paneKey: 'term-old',
              sessionId: SESSION,
              worktreePath: WORKTREE
            },
            at: '2026-01-01T00:00:00Z'
          }
        ]
      },
      []
    )
    const drifted = await createOrcaRunner(host, {
      store,
      depFs: fsTree({}),
      depHomedir: () => HOME
    }).resume({
      id: 'T-9',
      agentKind: 'qoder-cli',
      prompt: 'p',
      projectId: 'orca-proj-1',
      text: '继续'
    })
    expect(host.terminal.create).toHaveBeenCalledTimes(1)
    expect(host.terminal.create.mock.calls[0][0].command).toContain(`--resume=${SESSION}`)
    expect(drifted.paneKey).toBe('term-drift')
    expect(store.__audits()).toEqual([
      {
        kind: RESUME_TRANSCRIPT_AUDIT_KIND,
        detail: {
          taskId: 'T-9',
          sessionId: SESSION,
          status: 'unverifiable',
          reason: 'projects_layout_unknown',
          bytes: null,
          transcriptPath: TRANSCRIPT,
          worktreePath: WORKTREE
        }
      }
    ])
  })

  it('runner.resume：锚点会话没有 transcript → 抛错 + 落审计，一条 --resume 命令都不发', async () => {
    const host = fakeHost()
    host.terminal.create = vi.fn(async () => ({ terminalId: 'term-r9' }))
    const store = fakeStore(
      {
        'T-9': [
          {
            id: 1,
            taskId: 'T-9',
            kind: 'launched',
            payload: {
              runId: 'identity:wh9',
              paneKey: 'term-r9',
              sessionId: '9a697ada-0000-0000-0000-000000000000',
              worktreePath: WORKTREE
            },
            at: '2026-01-01T00:00:00Z'
          }
        ]
      },
      []
    )
    // 真机形状：目录看得见，只有那个进程级空壳 id 的 jsonl 不在。
    const absentFs = fsTree({
      [PROJECTS_ROOT]: 4096,
      [PROJECT_DIR]: 4096,
      [join(PROJECT_DIR, '702a39e1-1111-2222-3333-444455556666.jsonl')]: 4096
    })
    const runner = createOrcaRunner(host, { store, depFs: absentFs, depHomedir: () => HOME })
    await expect(
      runner.resume({
        id: 'T-9',
        agentKind: 'qoder-cli',
        prompt: 'p',
        projectId: 'orca-proj-1',
        text: '继续'
      })
    ).rejects.toThrow(/没有 transcript/)
    expect(host.terminal.create).not.toHaveBeenCalled()
    expect(store.__audits()).toEqual([
      {
        kind: RESUME_TRANSCRIPT_AUDIT_KIND,
        detail: {
          taskId: 'T-9',
          sessionId: '9a697ada-0000-0000-0000-000000000000',
          status: 'absent',
          reason: 'no_such_file',
          bytes: 0,
          transcriptPath: `${HOME}\\.qoder\\projects\\${PROJECT_KEY}\\9a697ada-0000-0000-0000-000000000000.jsonl`,
          worktreePath: WORKTREE
        }
      }
    ])
  })

  it('runner.resume：transcript 在 → 照常发 --resume；核验不了（无路径）也只记审计不改判', async () => {
    const withTranscript = {
      async stat() {
        return { size: 20_480 }
      }
    }
    const host = fakeHost()
    host.terminal.create = vi.fn(async () => ({ terminalId: 'term-ok' }))
    const launched = (sessionId) => [
      {
        id: 1,
        taskId: 'T-9',
        kind: 'launched',
        payload: { runId: 'identity:wh9', paneKey: 'term-old', sessionId, worktreePath: WORKTREE },
        at: '2026-01-01T00:00:00Z'
      }
    ]
    const task = {
      id: 'T-9',
      agentKind: 'qoder-cli',
      prompt: 'p',
      projectId: 'orca-proj-1',
      text: '继续'
    }
    const okStore = fakeStore({ 'T-9': launched(SESSION) }, [])
    const ok = await createOrcaRunner(host, {
      store: okStore,
      depFs: withTranscript,
      depHomedir: () => HOME
    }).resume(task)
    expect(ok.paneKey).toBe('term-ok')
    expect(host.terminal.create.mock.calls[0][0].command).toContain(`--resume=${SESSION}`)
    expect(okStore.__audits()).toEqual([])

    // 无 worktreePath：核验不了 ≠ 不可续，仍发命令（只落一条审计说明没能核验）
    const blindHost = fakeHost()
    blindHost.terminal.create = vi.fn(async () => ({ terminalId: 'term-blind' }))
    const blindStore = fakeStore(
      {
        'T-9': [
          {
            ...launched(SESSION)[0],
            payload: { runId: 'identity:wh9', paneKey: 'term-old', sessionId: SESSION }
          }
        ]
      },
      []
    )
    await createOrcaRunner(blindHost, {
      store: blindStore,
      depFs: withTranscript,
      depHomedir: () => HOME
    }).resume(task)
    expect(blindHost.terminal.create).toHaveBeenCalledTimes(1)
    expect(blindStore.__audits()).toEqual([
      {
        kind: RESUME_TRANSCRIPT_AUDIT_KIND,
        detail: {
          taskId: 'T-9',
          sessionId: SESSION,
          status: 'unverifiable',
          reason: 'transcript_path_unknown',
          bytes: null
        }
      }
    ])
  })
})

/**
 * D84 空转正（任务 4）：terminal.read 读得通、终端还在，但进程已经干净退出且什么都没吐
 * （97ms exit 0 的形状）。terminal_gone 要求读**抛错**，管不到这一类，于是它只能等 2700s 墙钟。
 * 这条计数与它互补：连续 N 个 tick「可读 + 零事件 + 尾部无 JSON 行」即候选。
 */
describe('D84 空转正探针（pollEmptySpins）', () => {
  const row = (id = 'T-8', extra = {}) => [
    { id, agentKind: 'qoder-cli', status: 'running', ...extra }
  ]
  const launch = (payload = {}) => ({
    id: 1,
    taskId: 'T-8',
    kind: 'launched',
    payload: { runId: 'w8', paneKey: 't8', ...payload },
    at: '2026-01-01T00:00:00Z'
  })
  /** 可读但零产出的终端（只有提示符/空行，没有任何 stream-json 事件行）。 */
  function quietHost(lines = ['PS C:\\wt>']) {
    const host = fakeHost()
    host.terminal.read = vi.fn(async () => ({ lines: [...lines], truncated: false }))
    return host
  }
  const ticks = EMPTY_SPIN_TICK_THRESHOLD

  it('hasHeadlessEventLine：只认解析得动的 JSON 行（提示符/折行残片不算产出）', () => {
    expect(hasHeadlessEventLine([])).toBe(false)
    expect(hasHeadlessEventLine(null)).toBe(false)
    expect(hasHeadlessEventLine(['PS C:\\wt>', '', '   '])).toBe(false)
    expect(hasHeadlessEventLine(['{"type":"system","subtype":"init"}'])).toBe(true)
    // 折行撕开的半截 JSON：与 parseHeadlessTerminalLines 的噪声口径一致，按「不是事件行」处理。
    expect(hasHeadlessEventLine(['{"type":"assist'])).toBe(false)
  })

  it('连续 tick 可读且零产出 → 达阈值报候选（带 paneKey 与计数）', async () => {
    const timeline = [launch()]
    const store = fakeStore({ 'T-8': timeline }, row())
    const runner = createOrcaRunner(quietHost(), { store })
    for (let i = 0; i < ticks - 1; i += 1) {
      await runner.pollEvents()
      expect(await runner.pollEmptySpins()).toEqual([]) // 阈值前一个都不报
    }
    await runner.pollEvents()
    // F-735 扩了这条的期望形状：候选现在自带探针五格（行上没有 worktreePath 时探针一步 IO 都不发，
    // 直接 transcript_dir_unknown ⇒ unverifiable，**不影响原判据**——这正是这条要钉住的语义）。
    expect(await runner.pollEmptySpins()).toEqual([
      {
        taskId: 'T-8',
        paneKey: 't8',
        quietTicks: ticks,
        tickThreshold: ticks,
        launchedAt: '2026-01-01T00:00:00Z',
        transcriptStatus: 'unverifiable',
        transcriptBytes: null,
        transcriptMtimeMs: null,
        transcriptPath: null,
        transcriptReason: 'transcript_dir_unknown',
        vetoedCount: 0
      }
    ])
  })

  it('尾部出现任何 JSON 事件行 / 有新事件入账 → 计数归零，不报空转', async () => {
    const lines = ['PS C:\\wt>']
    const host = quietHost(lines)
    const store = fakeStore({ 'T-8': [launch()] }, row())
    const runner = createOrcaRunner(host, { store })
    for (let i = 0; i < ticks; i += 1) await runner.pollEvents()
    expect((await runner.pollEmptySpins())[0].quietTicks).toBe(ticks)
    // agent 真的开始吐东西了
    lines.push(JSON.stringify({ type: 'assistant', message: { content: [] }, session_id: 's-1' }))
    await runner.pollEvents()
    expect(await runner.pollEmptySpins()).toEqual([])
  })

  it('别的通道在送事件（tool_call）→ 计数作废，判据让位给「进程活着」', async () => {
    const timeline = [launch()]
    const store = fakeStore({ 'T-8': timeline }, row())
    const runner = createOrcaRunner(quietHost(), { store })
    for (let i = 0; i < ticks; i += 1) await runner.pollEvents()
    expect(await runner.pollEmptySpins()).toHaveLength(1)
    timeline.push({ id: 2, taskId: 'T-8', kind: 'tool_call', payload: { tool: 'Bash' }, at: 'y' })
    expect(await runner.pollEmptySpins()).toEqual([])
  })

  it('非无头任务 / 无 paneKey / 任务不再 running / 读不通 → 一律不报（不与 terminal_gone 抢）', async () => {
    const tuiTimeline = [launch({})]
    const tuiStore = fakeStore({ 'T-8': tuiTimeline }, row('T-8', { agentKind: 'qoder' }))
    const tuiRunner = createOrcaRunner(quietHost(), { store: tuiStore })
    for (let i = 0; i < ticks; i += 1) await tuiRunner.pollEvents()
    expect(await tuiRunner.pollEmptySpins()).toEqual([])

    const noPane = [launch({ paneKey: null })]
    const noPaneRunner = createOrcaRunner(quietHost(), {
      store: fakeStore({ 'T-8': noPane }, row())
    })
    for (let i = 0; i < ticks; i += 1) await noPaneRunner.pollEvents()
    expect(await noPaneRunner.pollEmptySpins()).toEqual([])

    // 收口后计数不再有人读：任务离开 running 即剪枝。
    const rows = row()
    const store = fakeStore({ 'T-8': [launch()] }, rows)
    const runner = createOrcaRunner(quietHost(), { store })
    for (let i = 0; i < ticks; i += 1) await runner.pollEvents()
    expect(await runner.pollEmptySpins()).toHaveLength(1)
    rows[0].status = 'wait_review'
    await runner.pollEvents()
    expect(await runner.pollEmptySpins()).toEqual([])

    // 读不通是 terminal_gone 的活（那里计数抛错、这条不涨）。
    const angryHost = fakeHost()
    angryHost.terminal.read = vi.fn(async () => {
      throw new Error('terminal.read: 终端不存在')
    })
    const angryRunner = createOrcaRunner(angryHost, {
      store: fakeStore({ 'T-8': [launch()] }, row())
    })
    for (let i = 0; i < ticks; i += 1) await angryRunner.pollEvents()
    expect(await angryRunner.pollEmptySpins()).toEqual([])
  })
})

/**
 * F-735（真机 T-180 误杀）：empty_spin 原有两道活体信号都依赖 launched.payload.paneKey 指对面板，
 * 而 qodercli 的转录目录是宿主自己落盘、与面板无关的事实源。本节钉两件事：① 探针只做
 * stat/lstat/readdir，绝不读正文、绝不穿 reparse 条目；② 只有 growing 否决判死并清零，而
 * quiet / absent / unverifiable 一律不影响原判据（别把误杀换成永不收口）。
 */
describe('F-735 目录级转录活体探针与 empty_spin 否决闸', () => {
  const HOME = 'C:\\Users\\Admin'
  const WORKTREE = 'C:\\Users\\Admin\\orca\\workspaces\\orca-fleet-console\\agent-T-180'
  const PROJECT_KEY = 'C--Users-Admin-orca-workspaces-orca-fleet-console-agent-T-180'
  const PROJECTS_ROOT = join(HOME, '.qoder', 'projects')
  const PROJECT_DIR = join(PROJECTS_ROOT, PROJECT_KEY)
  const FILE = join(PROJECT_DIR, 'sess-a.jsonl')
  const LINK = join(PROJECT_DIR, 'sess-b.jsonl')
  const JLINK = join(PROJECT_DIR, 'sess-c.jsonl')
  const zero = { size: 0, mtimeMs: 0 }
  const BLANK_DIR = { [PROJECTS_ROOT]: zero, [PROJECT_DIR]: zero }
  const ticks = EMPTY_SPIN_TICK_THRESHOLD

  /**
   * **按路径区分**的假 fs，每次调用记一对 [op, path]：没声明的路径 = ENOENT，throwOn 改错误码，
   * PROJECT_DIR 没声明时 readdir 抛 ENOENT（= 目录看不见），hidden 那条链「列目录看不出、lstat 才
   * 看得出」。readFile / realpath 是故意挂的诱饵：探针一旦调用就留下痕迹并直接抛——纪律靠流水断言。
   */
  function growthFs({ entries = {}, throwOn = {} } = {}) {
    const io = []
    const err = (code, path) => Object.assign(new Error(`${code}: ${path}`), { code })
    const node = (path, seen = true) => ({
      size: entries[path].size,
      mtimeMs: entries[path].mtimeMs,
      isSymbolicLink: () => seen && entries[path].isSymbolicLink === true,
      isJunction: () => seen && entries[path].isJunction === true
    })
    const look = (op, path) => {
      io.push([op, path])
      const code = throwOn[path] ?? (entries[path] === undefined ? 'ENOENT' : null)
      if (code !== null) throw err(code, path)
      return node(path)
    }
    const refuse = (op) => async (path) => {
      io.push([op, path])
      throw new Error(`探针越界调用 ${op}`)
    }
    return {
      io,
      entries,
      stat: async (path) => look('stat', path),
      lstat: async (path) => look('lstat', path),
      readdir: async (path, opts) => {
        io.push([opts?.withFileTypes ? 'readdir:types' : 'readdir', path])
        const code = throwOn[path] ?? (entries[PROJECT_DIR] === undefined ? 'ENOENT' : null)
        if (code !== null) throw err(code, path)
        if (path !== PROJECT_DIR) throw err('ENOTDIR', path)
        return Object.keys(entries)
          .filter((x) => x.startsWith(`${path}\\`))
          .map((x) => ({ ...node(x, entries[x].hidden !== true), name: x.slice(path.length + 1) }))
      },
      readFile: refuse('readFile'),
      realpath: refuse('realpath')
    }
  }

  /** 布局齐备 + 一个给定字节数的 jsonl（中途改 size 即模拟「在长」）。 */
  const fsWith = (size, extra = {}) =>
    growthFs({ entries: { ...BLANK_DIR, [FILE]: { size, mtimeMs: 1_700_000_000_000 }, ...extra } })
  const probe = (fs, prevBytes) =>
    probeHeadlessTranscriptGrowth({ fs, homeDir: HOME, worktreePath: WORKTREE, prevBytes })

  it('探针四态：字节变大才 growing，没变是 quiet，没有上一轮样本是不否决的 unverifiable', async () => {
    const fs = fsWith(400)
    expect(await probe(fs)).toMatchObject({ status: 'unverifiable', bytes: 400 })
    expect((await probe(fs)).reason).toBe('no_previous_sample')
    expect(await probe(fs, 100)).toMatchObject({ status: 'growing', path: FILE, bytes: 400 })
    expect(await probe(fs, 400)).toMatchObject({ status: 'quiet', reason: 'bytes_unchanged' })
    expect((await probe(fs, 900)).status).toBe('quiet')
    // 取不到的格子是 null 不是 0（0 会被读成「空转录」）；拼不出目录名同样是不否决的 unverifiable。
    const blind = await probeHeadlessTranscriptGrowth({ fs, homeDir: HOME, worktreePath: null })
    expect([blind.status, blind.bytes, blind.mtimeMs]).toEqual(['unverifiable', null, null])
    expect([blind.path, blind.reason]).toEqual([null, 'transcript_dir_unknown'])
    // 布局开不动（stat 抛错）= 没有证据，与「证据表明没有」（目录/文件缺失）是两种不同的没有。
    const blocked = growthFs({ entries: BLANK_DIR, throwOn: { [PROJECTS_ROOT]: 'EPERM' } })
    expect(await probe(blocked)).toMatchObject({ status: 'unverifiable', reason: 'stat_eperm' })
    const noDir = growthFs({ entries: { [PROJECTS_ROOT]: zero } })
    expect(await probe(noDir)).toMatchObject({ status: 'absent', reason: 'project_dir_missing' })
    const stray = join(PROJECT_DIR, 'note.txt')
    const notes = growthFs({ entries: { ...BLANK_DIR, [stray]: { size: 9, mtimeMs: 5 } } })
    expect(await probe(notes)).toMatchObject({ status: 'absent', reason: 'no_transcript_files' })
    // 非 jsonl 条目不配一次 IO；抛错也没抛穿（stat / readdir 之外什么都没发）。
    expect(notes.io.map(([op]) => op)).toEqual(['stat', 'readdir:types'])
  })

  it('reparse 条目判掉即止：对它没有 stat 之外的 IO，绝不 realpath / 读正文', async () => {
    // 两条链都指向远大于 FILE 的转录——探针一旦跟随就会被判成 growing（一次假否决）。
    // JLINK 在 readdir 给出的形状里就看得出是 junction（连 lstat 都不必发）；LINK 要 lstat 才看得出。
    const fs = fsWith(100, {
      [LINK]: { size: 90_000, mtimeMs: 1_800_000_000_000, isSymbolicLink: true, hidden: true },
      [JLINK]: { size: 80_000, mtimeMs: 1_900_000_000_000, isJunction: true }
    })
    expect(await probe(fs, 50)).toMatchObject({ status: 'growing', path: FILE, bytes: 100 })
    expect(fs.io).toEqual([
      ['stat', PROJECTS_ROOT],
      ['readdir:types', PROJECT_DIR],
      ['lstat', FILE],
      ['lstat', LINK]
    ])
  })

  /** 静音面板 + running 的 qoder-cli 任务：工作树路径只从 store 行取，不依赖 launched 载荷。 */
  const spinningRunner = (fs) => {
    const row = [{ id: 'T-8', agentKind: 'qoder-cli', status: 'running', worktreePath: WORKTREE }]
    const ev = [{ id: 1, taskId: 'T-8', kind: 'launched', payload: { paneKey: 't8' }, at: 'x' }]
    const store = fakeStore({ 'T-8': ev }, row)
    const host = fakeHost()
    host.terminal.read = async () => ({ lines: ['PS C:\\wt>'], truncated: false })
    return createOrcaRunner(host, { store, depFs: fs, depHomedir: () => HOME })
  }

  it('growing 否决本轮判死并把计数清零：此后要再攒满阈值才报，且带着 vetoedCount', async () => {
    const fs = fsWith(100)
    const runner = spinningRunner(fs)
    for (let i = 0; i < ticks - 1; i += 1) {
      await runner.pollEvents()
      expect(await runner.pollEmptySpins()).toEqual([])
    }
    fs.entries[FILE].size = 400 // 转录在长 = 进程还活着，与面板有没有动过无关
    await runner.pollEvents()
    expect(await runner.pollEmptySpins()).toEqual([]) // ← 摘掉 growing 否决分支这一行就红
    // 清零的证据：之后一直 quiet，必须再攒满阈值个 tick 才报，而不是下一 tick 就报。
    for (let i = 0; i < ticks - 1; i += 1) {
      await runner.pollEvents()
      expect(await runner.pollEmptySpins()).toEqual([])
    }
    await runner.pollEvents()
    const [spin] = await runner.pollEmptySpins()
    expect(spin).toMatchObject({ quietTicks: ticks, transcriptBytes: 400, vetoedCount: 1 })
    expect(spin.transcriptPath).toBe(FILE)
  })

  // F-749 刀口：夹具 fsWith 写死 mtimeMs = 1_700_000_000_000（恒在窗外）且调用点取真时钟 Date.now()，
  // 所以推迟分支此前零运行时覆盖——把账销在推迟那一 tick（K7 那一类改法），2346 例一个都不红。
  it('mtime 新鲜只推迟不销账：窗内那 tick 不报，翻回窗外下一 tick 照报且 quietTicks 跨过阈值', async () => {
    const fs = fsWith(100)
    const runner = spinningRunner(fs)
    for (let i = 0; i < ticks - 1; i += 1) {
      await runner.pollEvents()
      expect(await runner.pollEmptySpins()).toEqual([])
    }
    fs.entries[FILE].mtimeMs = Date.now() - EMPTY_SPIN_MTIME_GRACE_MS + 60_000 // size 冻结 ⇒ status 仍是 quiet
    await runner.pollEvents()
    expect(await runner.pollEmptySpins()).toEqual([]) // 阈值那一 tick：推迟，不是判死
    fs.entries[FILE].mtimeMs = 1_700_000_000_000
    await runner.pollEvents()
    const [spin] = await runner.pollEmptySpins() // 账被销 ⇒ 这里取不到，下面 toMatchObject 即红
    expect(spin).toMatchObject({ quietTicks: ticks + 1, transcriptStatus: 'quiet', vetoedCount: 0 })
  })

  it('F-746 否决看整窗口而非末两样本：阈值前长过一次就清零重计（T-193 的形状）', async () => {
    const fs = fsWith(100)
    const runner = spinningRunner(fs)
    await runner.pollEvents()
    expect(await runner.pollEmptySpins()).toEqual([]) // tick1 没有比较基线：unverifiable 不否决
    fs.entries[FILE].size = 400 // 此后冻结在 400：增长只发生在窗口中间那一次
    for (let i = 0; i < ticks; i += 1) {
      await runner.pollEvents()
      // 摘掉 F-746 那一行 → 计数不被打断，第 5 轮凑满阈值就报，这条红在 i=4。
      expect(await runner.pollEmptySpins(), `tick ${i + 2}`).toEqual([])
    }
    // 不是「永不收口」：转录重新冻结后攒满阈值照旧判死，且账上留着那次否决。
    await runner.pollEvents()
    const [spin] = await runner.pollEmptySpins()
    expect(spin).toMatchObject({ quietTicks: ticks, transcriptBytes: 400, vetoedCount: 1 })
  })

  it('unverifiable / quiet / 重启失忆都不否决也不抛穿：判死照旧，探针格随候选交出', async () => {
    const run = async (fs, prime) => {
      const runner = spinningRunner(fs)
      for (let i = 0; i < ticks; i += 1) {
        await runner.pollEvents()
        if (prime) await runner.pollEmptySpins() // 每 tick 都采样，判死那一 tick 才有可比基线
      }
      return runner.pollEmptySpins() // 抛穿的话这一句就 reject
    }
    const blocked = growthFs({ entries: BLANK_DIR, throwOn: { [PROJECTS_ROOT]: 'EACCES' } })
    const [b] = await run(blocked, true)
    expect([b.transcriptStatus, b.transcriptReason]).toEqual(['unverifiable', 'stat_eacces'])
    expect([b.transcriptBytes, b.transcriptMtimeMs, b.transcriptPath]).toEqual([null, null, null])
    const [q] = await run(fsWith(100), true)
    expect([q.transcriptBytes, q.transcriptMtimeMs]).toEqual([100, 1_700_000_000_000])
    expect([q.transcriptPath, q.vetoedCount]).toEqual([FILE, 0])
    expect([q.transcriptStatus, q.transcriptReason]).toEqual(['quiet', 'bytes_unchanged'])
    // worker 重启即失忆：判死那一 tick 手上没有上一轮样本 ⇒ 不否决，但字节数照记（不是 0 冒充没有）。
    const [c] = await run(fsWith(100), false)
    expect(c.transcriptReason).toBe('no_previous_sample')
    expect([c.transcriptStatus, c.transcriptBytes, c.vetoedCount]).toEqual(['unverifiable', 100, 0])
  })
})

describe('D24 收口取证判定与单任务补读', () => {
  const RESULT = (extra = {}) =>
    JSON.stringify({ type: 'result', is_error: true, subtype: 'error_max_turns', ...extra })

  it('judgeHeadlessResultTail：完整 result（含软折行还原）判 complete', () => {
    const full = RESULT()
    const complete = judgeHeadlessResultTail(['banner', full])
    expect(complete.state).toBe('complete')
    expect(complete.result?.subtype).toBe('error_max_turns')

    // 物理行撕裂成两段，拼回去能解析 → complete
    const folded = judgeHeadlessResultTail([full.slice(0, 12), full.slice(12)])
    expect(folded.state).toBe('complete')
  })

  it('judgeHeadlessResultTail：半行 result（JSON 未闭合）判 partial，非 result 半行判 absent', () => {
    // 半行 result：以 { 开头、已含 "type":"res 但还没闭合
    expect(judgeHeadlessResultTail([`${RESULT().slice(0, 30)}`]).state).toBe('partial')
    // 软折行：起始行是 result 头，续行还没补上闭合
    expect(
      judgeHeadlessResultTail(['{"type":"result","subtype":"error_max_turns",', '"is_error":true'])
        .state
    ).toBe('partial')
    // assistant 半行不是 result 痕迹
    expect(judgeHeadlessResultTail(['{"type":"assistant","message":{']).state).toBe('absent')
    // 纯噪声 / 空
    expect(judgeHeadlessResultTail(['just noise', '']).state).toBe('absent')
    expect(judgeHeadlessResultTail(null).state).toBe('absent')
  })

  it('D24 真机停摆复现：任务已不在 running（wait_review）时 pollTaskEvents 仍读终端并入账 result', async () => {
    const host = fakeHost()
    host.has = () => true
    host.terminal.read = vi.fn(async () => ({ lines: [RESULT()], truncated: false }))
    const store = {
      // 关键：任务不是 running；旧 pollEvents 只列 running 会整个跳过它。
      async listTasks(filter = {}) {
        const all = [{ id: 'T-8', agentKind: 'qoder-cli', status: 'wait_review' }]
        return filter?.status ? all.filter((t) => t.status === filter.status) : all
      },
      async listEvents() {
        return [{ id: 1, taskId: 'T-8', kind: 'launched', payload: { runId: 'w8', paneKey: 't8' } }]
      }
    }
    const runner = createOrcaRunner(host, { store })
    expect(await runner.pollEvents()).toEqual([]) // 旧通道按 running 过滤，读不到
    const batch = await runner.pollTaskEvents('T-8')
    expect(batch?.taskId).toBe('T-8')
    expect(batch?.events).toEqual([
      expect.objectContaining({ kind: 'result', subtype: 'error_max_turns', isError: true })
    ])
    expect(host.terminal.read).toHaveBeenCalledWith({ terminalId: 't8', maxLines: 800 })
    // 同一批旧行再读 → seen 去重窗口把已入账事件挡掉
    expect((await runner.pollTaskEvents('T-8'))?.events).toEqual([])
  })
})

describe('readForkHead：宿主不给 head 时的 fork 点兜底读数（PRD 决议 25）', () => {
  const SHA = '331bc30a1f2e3d4c5b6a79887766554433221100'
  const gate = { isEnabled: async () => true }

  it('闸门关掉 → null，且一个进程都不 spawn', async () => {
    const execFile = vi.fn()
    const out = await readForkHead('C:/worktrees/agent-T-9', {
      execFile,
      directGit: { isEnabled: async () => false }
    })
    expect(out).toBeNull()
    expect(execFile).not.toHaveBeenCalled()
  })

  it('空 / 纯空白 / 以 - 开头的路径 → null 且不 spawn（路径只进 cwd，不进 argv）', async () => {
    for (const bad of [undefined, null, '', '   ', '--output=/tmp/pwn']) {
      const execFile = vi.fn()
      const out = await readForkHead(bad, { execFile, directGit: gate })
      expect(out).toBeNull()
      expect(execFile).not.toHaveBeenCalled()
    }
  })

  it('git 报错 / 输出不像 SHA → null，绝不下一个假基线', async () => {
    const thrown = await readForkHead('C:/x', {
      execFile: async () => {
        throw Object.assign(new Error('fatal: not a git repository'), { stderr: 'fatal' })
      },
      directGit: gate
    })
    expect(thrown).toBeNull()
    for (const junk of ['', '   ', 'HEAD\n', 'not a sha', `${SHA} extra`]) {
      expect(
        await readForkHead('C:/x', { execFile: async () => ({ stdout: junk }), directGit: gate })
      ).toBeNull()
    }
  })

  it('正常路径：位置参数固定为 rev-parse --verify HEAD，cwd 收 worktree 绝对路径，返回去空白 SHA', async () => {
    const calls = []
    const out = await readForkHead('  C:/Users/Admin/wt/agent-T-21  ', {
      execFile: async (file, args, opts) => {
        calls.push({ file, args, opts })
        return { stdout: `${SHA}\n` }
      },
      directGit: gate
    })
    expect(out).toBe(SHA)
    expect(calls).toHaveLength(1)
    expect(calls[0].file).toBe('git')
    expect(calls[0].args).toEqual(['rev-parse', '--verify', 'HEAD'])
    expect(calls[0].opts.cwd).toBe('C:/Users/Admin/wt/agent-T-21')
    expect(calls[0].opts.windowsHide).toBe(true)
  })
})

describe('D69 缺省 base 的基线来源：本项目 repo 主线，不是宿主注册的默认基线', () => {
  const SHA_MAIN = '213110a8f0c1d2e3a4b5c6d7e8f90a1b2c3d4e5f'
  const SHA_AGENT = 'c53a20bd0f1e2d3c4b5a69788796a5b4c3d2e1f0'
  // 真机 T-114…T-117 的坏基线：上游 orca 的 main 快照，比主线落后 261 个提交。
  const SHA_WRONGBASE = '661efe8b9a6f1224ac54d5918c2823d24d65cb48'
  const gate = { isEnabled: async () => true }

  /** 真机 `git worktree list --porcelain` 形状：主工作树在第一条，agent 工作树在后面。 */
  const porcelain = (mainSha = SHA_MAIN) =>
    [
      'worktree D:/project/orca-fleet-console',
      `HEAD ${mainSha}`,
      'branch refs/heads/feat/fleet-console',
      '',
      'worktree C:/Users/Admin/orca/workspaces/orca-fleet-console/agent-T-117',
      `HEAD ${SHA_WRONGBASE}`,
      'branch refs/heads/fleet-agent/agent-T-117',
      ''
    ].join('\n')

  /** projectId 对得上的本机工作树行（真机 workspace.list 的字段形状）。 */
  const localRow = (over = {}) => ({
    id: 'identity:wt2:local:aaa',
    kind: 'worktree',
    name: 'agent-T-1',
    projectId: 'orca-proj-1',
    path: 'C:/Users/Admin/orca/workspaces/orca-fleet-console/agent-T-1',
    branch: 'fleet-agent/agent-T-1',
    hostId: 'local',
    ...over
  })
  const listWith = (rows) => ({ workspaces: rows, truncated: false })
  const headlessTask = { ...TASK, id: 'T-8', agentKind: 'qoder-cli', worktreeName: 'agent-T-8' }

  it('parsePrimaryWorktree：取第一条记录的路径/HEAD/分支，链接工作树的读数不参与', () => {
    expect(parsePrimaryWorktree(porcelain())).toEqual({
      path: 'D:/project/orca-fleet-console',
      sha: SHA_MAIN,
      ref: 'feat/fleet-console'
    })
    // 主工作树游离 HEAD（detached）：有 sha 没分支名，ref 如实 null。
    expect(
      parsePrimaryWorktree(
        [
          'worktree D:/r',
          `HEAD ${SHA_MAIN}`,
          'detached',
          '',
          `worktree D:/other`,
          `HEAD ${SHA_AGENT}`,
          ''
        ].join('\n')
      )
    ).toEqual({ path: 'D:/r', sha: SHA_MAIN, ref: null })
    for (const junk of [
      '',
      '   ',
      'worktree D:/r\nbranch refs/heads/main',
      'garbage\n',
      'worktree \nHEAD x'
    ]) {
      expect(parsePrimaryWorktree(junk)).toBeNull()
    }
  })

  it('解析成功 → 返回主线 ref+sha，git 只认 worktree list 且 cwd 是本项目的某个 worktree', async () => {
    const calls = []
    const out = await resolveProjectMainline(
      'orca-proj-1',
      { workspace: { list: async () => listWith([localRow()]) } },
      {
        execFile: async (file, args, opts) => {
          calls.push({ file, args, cwd: opts.cwd })
          return { stdout: porcelain() }
        },
        directGit: gate
      }
    )
    expect(out).toEqual({ ref: 'feat/fleet-console', sha: SHA_MAIN, reason: 'ok' })
    expect(calls).toHaveLength(1)
    expect(calls[0].file).toBe('git')
    expect(calls[0].args).toEqual(['--no-optional-locks', 'worktree', 'list', '--porcelain'])
    expect(calls[0].cwd).toBe('C:/Users/Admin/orca/workspaces/orca-fleet-console/agent-T-1')
  })

  it('真机缺陷形态：宿主默认基线是上游快照，解析结果仍是主线 tip', async () => {
    const out = await resolveProjectMainline(
      'orca-proj-1',
      { workspace: { list: async () => listWith([localRow({ head: SHA_WRONGBASE })]) } },
      { execFile: async () => ({ stdout: porcelain() }), directGit: gate }
    )
    expect(out.sha).toBe(SHA_MAIN)
    expect(out.sha).not.toBe(SHA_WRONGBASE)
  })

  it('闸门关掉 / 非本机宿主 / folder 行 / list 抛错 / git 失败 → 一律不编出基线，reason 可辨', async () => {
    const spawnNever = vi.fn()
    expect(
      await resolveProjectMainline(
        'orca-proj-1',
        { workspace: { list: spawnNever } },
        {
          execFile: vi.fn(),
          directGit: { isEnabled: async () => false }
        }
      )
    ).toEqual({ ref: null, sha: null, reason: 'gate_closed' })
    expect(spawnNever).not.toHaveBeenCalled()

    for (const rows of [
      [localRow({ hostId: 'ssh:build-1' })],
      [localRow({ hostId: 'runtime:vm9' })],
      [localRow({ kind: 'folder' })],
      [localRow({ projectId: '别的项目' })],
      [localRow({ path: '  ' })]
    ]) {
      const execFile = vi.fn()
      expect(
        await resolveProjectMainline(
          'orca-proj-1',
          { workspace: { list: async () => listWith(rows) } },
          {
            execFile,
            directGit: gate
          }
        )
      ).toEqual({ ref: null, sha: null, reason: 'no_candidate' })
      expect(execFile).not.toHaveBeenCalled()
    }

    expect(
      await resolveProjectMainline(
        'orca-proj-1',
        {
          workspace: {
            list: async () => {
              throw new Error('host boom')
            }
          }
        },
        { execFile: vi.fn(), directGit: gate }
      )
    ).toEqual({ ref: null, sha: null, reason: 'no_candidate' })

    expect(
      await resolveProjectMainline(
        'orca-proj-1',
        { workspace: { list: async () => listWith([localRow()]) } },
        {
          execFile: async () => {
            throw Object.assign(new Error('fatal: not a git repository'), { stderr: 'fatal' })
          },
          directGit: gate
        }
      )
    ).toEqual({ ref: null, sha: null, reason: 'git_failed' })
  })

  it('缺省 base 的 launch → 宿主收到解析出的主线分支名，不是 undefined（D69 验收①）', async () => {
    const host = fakeHost()
    host.workspace.list = vi.fn(async () => listWith([localRow({ id: 'identity:w9' })]))
    const execFile = vi.fn(async () => ({ stdout: porcelain() }))
    const runner = createOrcaRunner(host, { store: fakeStore(), execFile })
    const handle = await runner.launch({ ...TASK, base: null })
    expect(host.workspace.create.mock.calls[0][0].baseBranch).toBe('feat/fleet-console')
    expect(handle.baseResolution).toEqual({
      ref: 'feat/fleet-console',
      sha: SHA_MAIN,
      reason: 'ok'
    })
  })

  it('无头底座同样显式传主线；解析不出来时不传 baseBranch 并如实带回 reason（绝不静默用宿主默认）', async () => {
    const resolved = fakeHost()
    resolved.workspace.create = vi.fn(async () => ({ workspaceId: 'identity:wh8' }))
    resolved.workspace.list = vi.fn(async () =>
      listWith([localRow({ id: 'identity:wh8', name: 'agent-T-8' })])
    )
    resolved.terminal.create = vi.fn(async () => ({ terminalId: 'term-h8' }))
    await createOrcaRunner(resolved, {
      store: fakeStore(),
      execFile: async () => ({ stdout: porcelain() })
    }).launch({ ...headlessTask, base: null })
    expect(resolved.workspace.create.mock.calls[0][0].baseBranch).toBe('feat/fleet-console')

    const stuck = fakeHost()
    stuck.workspace.create = vi.fn(async () => ({ workspaceId: 'identity:wh8' }))
    stuck.workspace.list = vi.fn(async () => listWith([localRow({ hostId: 'ssh:build-1' })]))
    stuck.terminal.create = vi.fn(async () => ({ terminalId: 'term-h8' }))
    const handle = await createOrcaRunner(stuck, { store: fakeStore(), execFile: vi.fn() }).launch({
      ...headlessTask,
      base: null
    })
    expect('baseBranch' in stuck.workspace.create.mock.calls[0][0]).toBe(false)
    expect(handle.baseResolution).toEqual({ ref: null, sha: null, reason: 'no_candidate' })
  })

  it('显式 base → 原样透传且一次 git 都不打（解析只属于缺省路径）', async () => {
    const host = fakeHost()
    host.workspace.list = vi.fn(async () => listWith([localRow()]))
    const execFile = vi.fn()
    const handle = await createOrcaRunner(host, { store: fakeStore(), execFile }).launch(TASK)
    expect(host.workspace.create.mock.calls[0][0].baseBranch).toBe('main')
    expect(execFile).not.toHaveBeenCalled()
    expect('baseResolution' in handle).toBe(false)
  })
})

describe('createOrcaRunner.pollUsage（F-303 TUI token 采集）', () => {
  const launchedW = (workspaceId) => [
    { kind: 'launched', payload: { runId: workspaceId, paneKey: 'term-1' } }
  ]

  it('running 的 TUI 任务：按 launched 的 runId 当 workspaceId 调 listSessions，返回该 workspace 会话 token 之和', async () => {
    const host = fakeHost()
    host.agent.listSessions = vi.fn(async () => ({
      sessions: [
        { workspaceId: 'identity:w9', totalTokens: 120 },
        { workspaceId: 'identity:w9', totalTokens: 30 },
        { workspaceId: 'other:w1', totalTokens: 9999 }
      ],
      truncated: false
    }))
    const store = fakeStore({ 'T-9': launchedW('identity:w9') }, [
      { id: 'T-9', status: 'running', agentKind: 'qoder' }
    ])
    const runner = createOrcaRunner(host, { store })
    expect(await runner.pollUsage()).toEqual([{ taskId: 'T-9', tokens: 150 }])
    expect(host.agent.listSessions).toHaveBeenCalledWith({ workspaceId: 'identity:w9', limit: 200 })
  })

  it('wait_review 也采（最后一批 token 常在收口之后才进历史）', async () => {
    const host = fakeHost()
    host.agent.listSessions = vi.fn(async () => ({
      sessions: [{ workspaceId: 'w', totalTokens: 42 }],
      truncated: false
    }))
    const store = fakeStore({ 'T-1': launchedW('w') }, [
      { id: 'T-1', status: 'wait_review', agentKind: 'claude-code' }
    ])
    const runner = createOrcaRunner(host, { store })
    expect(await runner.pollUsage()).toEqual([{ taskId: 'T-1', tokens: 42 }])
  })

  it('无头任务不采（它的 usage 走 terminal result 通道，两条路不重叠）', async () => {
    const host = fakeHost()
    host.agent.listSessions = vi.fn(async () => ({
      sessions: [{ workspaceId: 'w', totalTokens: 5 }],
      truncated: false
    }))
    const store = fakeStore({ 'T-h': launchedW('w'), 'T-t': launchedW('w') }, [
      { id: 'T-h', status: 'running', agentKind: 'qoder-cli' },
      { id: 'T-t', status: 'running', agentKind: 'qoder' }
    ])
    const runner = createOrcaRunner(host, { store })
    expect(await runner.pollUsage()).toEqual([{ taskId: 'T-t', tokens: 5 }])
    expect(host.agent.listSessions).toHaveBeenCalledTimes(1)
  })

  it('没派发过（时间线无 launched runId）的任务跳过，不浪费 host call', async () => {
    const host = fakeHost()
    const store = fakeStore({ 'T-1': [] }, [{ id: 'T-1', status: 'running', agentKind: 'qoder' }])
    const runner = createOrcaRunner(host, { store })
    expect(await runner.pollUsage()).toEqual([])
    expect(host.agent.listSessions).not.toHaveBeenCalled()
  })

  it('宿主查不到该 workspace 的会话（SSH/WSL 历史不入列）→ 空批，不抛', async () => {
    const host = fakeHost()
    host.agent.listSessions = vi.fn(async () => ({
      sessions: [{ workspaceId: null, totalTokens: 800 }],
      truncated: false
    }))
    const store = fakeStore({ 'T-1': launchedW('identity:w9') }, [
      { id: 'T-1', status: 'running', agentKind: 'qoder' }
    ])
    const runner = createOrcaRunner(host, { store })
    expect(await runner.pollUsage()).toEqual([])
  })

  it('host.has("agent.listSessions")=false（旧宿主/缺 history:read）：抛 unsupported code，让调度器只 audit 一次', async () => {
    const host = fakeHost()
    host.has = (method) => method !== 'agent.listSessions'
    const store = fakeStore({}, [{ id: 'T-1', status: 'running', agentKind: 'qoder' }])
    const runner = createOrcaRunner(host, { store })
    const error = await runner.pollUsage().catch((e) => e)
    expect(error).toBeInstanceOf(RunnerUsageUnsupportedError)
    expect(error.code).toBe(RUNNER_USAGE_UNSUPPORTED)
    expect(host.agent.listSessions).not.toHaveBeenCalled()
  })

  it('窄接口没有 listSessions（未升级的 orca-host）：同样报 unsupported', async () => {
    const host = fakeHost()
    delete host.agent.listSessions
    const store = fakeStore({}, [{ id: 'T-1', status: 'running', agentKind: 'qoder' }])
    const runner = createOrcaRunner(host, { store })
    const error = await runner.pollUsage().catch((e) => e)
    expect(error.code).toBe(RUNNER_USAGE_UNSUPPORTED)
  })

  it('store 没有 listTasks：报 unsupported（无法枚举任务）', async () => {
    const host = fakeHost()
    const runner = createOrcaRunner(host, { store: { listEvents: async () => [] } })
    const error = await runner.pollUsage().catch((e) => e)
    expect(error.code).toBe(RUNNER_USAGE_UNSUPPORTED)
  })

  it('单个任务的 listSessions 抛错只跳过它，同批其它任务照常入账', async () => {
    const host = fakeHost()
    host.agent.listSessions = vi.fn(async ({ workspaceId }) => {
      if (workspaceId === 'w-bad') throw new Error('host call 瞬态失败')
      return { sessions: [{ workspaceId, totalTokens: 77 }], truncated: false }
    })
    const store = fakeStore({ 'T-bad': launchedW('w-bad'), 'T-good': launchedW('w-good') }, [
      { id: 'T-bad', status: 'running', agentKind: 'qoder' },
      { id: 'T-good', status: 'running', agentKind: 'qoder' }
    ])
    const runner = createOrcaRunner(host, { store })
    expect(await runner.pollUsage()).toEqual([{ taskId: 'T-good', tokens: 77 }])
  })

  it('走真实窄接口：createOrcaHost 包装的 agent.listSessions 透传到 host.call', async () => {
    const calls = []
    const host = createOrcaHost({
      host: {
        has: () => true,
        call: async (method, params) => {
          calls.push({ method, params })
          return { sessions: [{ workspaceId: 'w1', totalTokens: 9 }], truncated: false }
        }
      }
    })
    const store = fakeStore({ 'T-1': launchedW('w1') }, [
      { id: 'T-1', status: 'running', agentKind: 'qoder' }
    ])
    const runner = createOrcaRunner(host, { store })
    expect(await runner.pollUsage()).toEqual([{ taskId: 'T-1', tokens: 9 }])
    expect(calls[0].method).toBe('agent.listSessions')
  })

  /**
   * 5.4（CodeRabbit 5020688318）：原先只取最近一条 launched 的 runId，同一任务早期 workspace 的
   * 会话 token 会从求和里消失（换 worktree 的续跑轮 = 把上一轮的账丢掉）。现在按时间线里**全部**
   * launched 的 workspace 逐个采集后求和，并按 sessionId 去重防同会话跨 workspace 双计。
   */
  it('5.4 旧 workspace 的会话仍计入：两条 launched = 两次 listSessions，求和覆盖两轮', async () => {
    const host = fakeHost()
    host.agent.listSessions = vi.fn(async ({ workspaceId }) => ({
      sessions: [
        { sessionId: `s-${workspaceId}`, workspaceId, totalTokens: workspaceId === 'w-old' ? 100 : 25 },
        { sessionId: 'foreign', workspaceId: 'w-fore', totalTokens: 9999 }
      ],
      truncated: false
    }))
    const store = fakeStore(
      {
        'T-9': [
          { kind: 'launched', payload: { runId: 'w-old', paneKey: 'p1' } },
          { kind: 'transition', payload: {} },
          { kind: 'launched', payload: { runId: 'w-new', paneKey: 'p2' } }
        ]
      },
      [{ id: 'T-9', status: 'running', agentKind: 'qoder' }]
    )
    const runner = createOrcaRunner(host, { store })
    expect(await runner.pollUsage()).toEqual([{ taskId: 'T-9', tokens: 125 }])
    expect(host.agent.listSessions.mock.calls.map((call) => call[0].workspaceId)).toEqual([
      'w-old',
      'w-new'
    ])
  })

  it('5.4 同一 workspace 多次续跑只查一次；payload 记 workspaceId 键（旧形状）也认', async () => {
    const host = fakeHost()
    host.agent.listSessions = vi.fn(async ({ workspaceId }) => ({
      sessions: [{ sessionId: 's1', workspaceId, totalTokens: 40 }],
      truncated: false
    }))
    const store = fakeStore(
      {
        'T-9': [
          { kind: 'launched', payload: { runId: 'w1', paneKey: 'p1' } },
          { kind: 'launched', payload: { workspaceId: 'w1', paneKey: 'p2' } },
          { kind: 'launched', payload: { runId: 'w1', paneKey: 'p3' } }
        ]
      },
      [{ id: 'T-9', status: 'wait_review', agentKind: 'qoder' }]
    )
    expect(await createOrcaRunner(host, { store }).pollUsage()).toEqual([
      { taskId: 'T-9', tokens: 40 }
    ])
    expect(host.agent.listSessions).toHaveBeenCalledTimes(1)
  })

  it('5.4 同一 sessionId 跨 workspace 只计一次（双计会让水位线虚高，这条通道只允许漏记）', async () => {
    const host = fakeHost()
    host.agent.listSessions = vi.fn(async ({ workspaceId }) => ({
      sessions:
        workspaceId === 'w-old'
          ? [
              { sessionId: 'shared', workspaceId: 'w-old', totalTokens: 100 },
              { sessionId: 'only-old', workspaceId: 'w-old', totalTokens: 10 }
            ]
          : [
              // 同一条会话在两个 workspace 的历史页里都出现（宿主按 hostId 列，不按 workspace 过滤干净）
              { sessionId: 'shared', workspaceId: 'w-new', totalTokens: 100 },
              { sessionId: 'only-new', workspaceId: 'w-new', totalTokens: 30 }
            ],
      truncated: false
    }))
    const store = fakeStore(
      {
        'T-9': [
          { kind: 'launched', payload: { runId: 'w-old' } },
          { kind: 'launched', payload: { runId: 'w-new' } }
        ]
      },
      [{ id: 'T-9', status: 'running', agentKind: 'qoder' }]
    )
    expect(await createOrcaRunner(host, { store }).pollUsage()).toEqual([
      { taskId: 'T-9', tokens: 140 }
    ])
  })

  it('5.4 换 worktree 重跑后的增量入账：旧基线不重复计、观测变小不倒扣', async () => {
    const host = fakeHost()
    let known = { 'w-old': 100, 'w-new': 0 }
    host.agent.listSessions = vi.fn(async ({ workspaceId }) => ({
      sessions: [{ sessionId: `s-${workspaceId}`, workspaceId, totalTokens: known[workspaceId] }],
      truncated: false
    }))
    const store = fakeStore(
      {
        'T-9': [
          { kind: 'launched', payload: { runId: 'w-old' } },
          { kind: 'launched', payload: { runId: 'w-new' } }
        ]
      },
      [{ id: 'T-9', status: 'running', agentKind: 'qoder' }]
    )
    const runner = createOrcaRunner(host, { store })

    // 第一轮（新 workspace 还没产出）：观测 100，与旧基线 100 对齐 → 不再入账。
    expect(await runner.pollUsage()).toEqual([{ taskId: 'T-9', tokens: 100 }])
    expect(computeUsageCredit(100, 100)).toBe(0)
    // 新 workspace 跑了 25：观测 125 → 只补 25（旧的那 100 早已入账，不会重复）。
    known = { 'w-old': 100, 'w-new': 25 }
    expect(await runner.pollUsage()).toEqual([{ taskId: 'T-9', tokens: 125 }])
    expect(computeUsageCredit(125, 100)).toBe(25)
    // 历史被裁剪 / 宿主暂时查不到某个 workspace：观测值变小也只停一轮，绝不倒扣。
    known = { 'w-old': 100, 'w-new': 10 }
    expect(computeUsageCredit((await runner.pollUsage())[0].tokens, 125)).toBe(0)
  })

  it('5.4 任务任一 workspace 查失败 → 整个任务这轮跳过（不发半个求和），其它任务照常', async () => {
    const host = fakeHost()
    host.agent.listSessions = vi.fn(async ({ workspaceId }) => {
      if (workspaceId === 'w-bad') throw new Error('host call 瞬态失败')
      return { sessions: [{ sessionId: `s-${workspaceId}`, workspaceId, totalTokens: 60 }], truncated: false }
    })
    const store = fakeStore(
      {
        'T-half': [
          { kind: 'launched', payload: { runId: 'w-ok' } },
          { kind: 'launched', payload: { runId: 'w-bad' } }
        ],
        'T-good': [{ kind: 'launched', payload: { runId: 'w-ok2' } }]
      },
      [
        { id: 'T-half', status: 'running', agentKind: 'qoder' },
        { id: 'T-good', status: 'running', agentKind: 'qoder' }
      ]
    )
    expect(await createOrcaRunner(host, { store }).pollUsage()).toEqual([
      { taskId: 'T-good', tokens: 60 }
    ])
  })

  it('5.4 时间线读不到（store 抖动）→ 跳过该任务而不是抛穿整批', async () => {
    const host = fakeHost()
    host.agent.listSessions = vi.fn(async ({ workspaceId }) => ({
      sessions: [{ sessionId: 's', workspaceId, totalTokens: 5 }],
      truncated: false
    }))
    const store = {
      async listTasks() {
        return [
          { id: 'T-boom', status: 'running', agentKind: 'qoder' },
          { id: 'T-ok', status: 'running', agentKind: 'qoder' }
        ]
      },
      async listEvents(taskId) {
        if (taskId === 'T-boom') throw new Error('SQLITE_BUSY')
        return [{ kind: 'launched', payload: { runId: 'w-ok' } }]
      }
    }
    expect(await createOrcaRunner(host, { store }).pollUsage()).toEqual([
      { taskId: 'T-ok', tokens: 5 }
    ])
  })
})

describe('5.4 collectLaunchedWorkspaceIds（时间线里全部 launched 的 workspace）', () => {
  it('多条 launched 的 runId 全收（重复去重、保时间线顺序）', () => {
    expect(
      collectLaunchedWorkspaceIds([
        { kind: 'launched', payload: { runId: 'w1' } },
        { kind: 'transition', payload: { runId: 'ignored' } },
        { kind: 'launched', payload: { runId: 'w2' } },
        { kind: 'launched', payload: { runId: 'w1' } }
      ])
    ).toEqual(['w1', 'w2'])
  })

  it('runId 之外还认 workspaceId 键（调用方写的旧形状），同一行两个键都收', () => {
    expect(
      collectLaunchedWorkspaceIds([
        { kind: 'launched', payload: { workspaceId: 'w-a' } },
        { kind: 'launched', payload: { runId: 'w-b', workspaceId: 'w-c' } }
      ])
    ).toEqual(['w-a', 'w-b', 'w-c'])
  })

  it('脏形状一律不产 id：缺 payload/空串/非字符串/非数组/别的 kind', () => {
    expect(collectLaunchedWorkspaceIds(undefined)).toEqual([])
    expect(collectLaunchedWorkspaceIds({})).toEqual([])
    expect(
      collectLaunchedWorkspaceIds([
        { kind: 'launched' },
        { kind: 'launched', payload: null },
        { kind: 'launched', payload: { runId: '' } },
        { kind: 'launched', payload: { runId: 42 } },
        { kind: 'launched', payload: { workspaceId: '   ' } },
        { kind: 'headless_result', payload: { runId: 'w9' } }
      ])
    ).toEqual([])
  })
})

describe('D21 collectLaunchedPaneKeys / closeTaskTerminals', () => {
  const launched = (paneKey) => ({ kind: 'launched', payload: { runId: 'w', paneKey } })

  it('collectLaunchedPaneKeys：只认 launched 的非空 paneKey，去重、保序、支持 exclude', () => {
    const events = [
      launched('term-1'),
      { kind: 'headless_output', payload: { text: 'x' } },
      launched(''),
      launched(null),
      launched(42),
      { kind: 'launched', payload: {} },
      launched('term-2'),
      launched('term-1'),
      launched('term-3')
    ]
    expect(collectLaunchedPaneKeys(events)).toEqual(['term-1', 'term-2', 'term-3'])
    expect(collectLaunchedPaneKeys(events, { exclude: ['term-2'] })).toEqual(['term-1', 'term-3'])
    expect(collectLaunchedPaneKeys(null)).toEqual([])
  })

  it('closeTaskTerminals：逐个 terminal.close；单个失败收进 failed 且不抛错，重复 paneKey 只关一次', async () => {
    const host = fakeHost()
    host.terminal.close = vi.fn(async ({ terminalId }) => {
      if (terminalId === 'term-bad') throw new Error('action_failed')
      return { closed: true }
    })
    const runner = createOrcaRunner(host, { store: fakeStore() })
    const out = await runner.closeTaskTerminals(
      { id: 'T-1' },
      { paneKeys: ['term-a', 'term-bad', 'term-a'] }
    )
    expect(out.closed).toEqual(['term-a'])
    expect(out.failed).toEqual([{ paneKey: 'term-bad', reason: 'action_failed' }])
    expect(host.terminal.close).toHaveBeenCalledTimes(2)
  })

  it('closeTaskTerminals：未传 paneKeys 时从时间线收集全部 launched paneKey', async () => {
    const host = fakeHost()
    const store = fakeStore({ 'T-1': [launched('term-1'), launched('term-2'), launched('term-1')] })
    const runner = createOrcaRunner(host, { store })
    const out = await runner.closeTaskTerminals({ id: 'T-1' })
    expect(out.closed).toEqual(['term-1', 'term-2'])
    expect(host.terminal.close).toHaveBeenCalledTimes(2)
  })

  it('closeTaskTerminals：host 没有 terminal.close 时全部收进 failed，不抛错', async () => {
    const host = fakeHost()
    delete host.terminal.close
    const runner = createOrcaRunner(host, { store: fakeStore() })
    const out = await runner.closeTaskTerminals({ id: 'T-1' }, { paneKeys: ['term-1'] })
    expect(out.closed).toEqual([])
    expect(out.failed).toHaveLength(1)
  })
})

describe('D22 派发失败探针：terminal 尾部判定「CLI 立即失败」（B）', () => {
  const LAUNCHED_AT = '2026-12-09T00:00:00.000Z'
  const baseMs = Date.parse(LAUNCHED_AT)

  /** @param {{ lines?: string[], readThrows?: boolean }} [opts] */
  function probeHost({ lines = [], readThrows = false } = {}) {
    const host = fakeHost()
    host.has = () => true
    host.terminal.read = vi.fn(async () => {
      if (readThrows) throw new Error('terminal gone')
      return { lines, truncated: false }
    })
    return host
  }

  /** @param {{ extraEvents?: object[], launchedPayload?: object }} [opts] */
  function probeStore({ extraEvents = [], launchedPayload = {} } = {}) {
    return {
      async listTasks() {
        return [{ id: 'T-66', agentKind: 'qoder-cli', status: 'running' }]
      },
      async listEvents(taskId) {
        if (taskId !== 'T-66') return []
        return [
          {
            id: 1,
            taskId: 'T-66',
            kind: 'launched',
            payload: { runId: 'w66', paneKey: 't66', ...launchedPayload },
            at: LAUNCHED_AT
          },
          ...extraEvents
        ]
      }
    }
  }

  it('CLI 立即报错（unknown option）→ 命中一条派发失败', async () => {
    const host = probeHost({
      lines: ['qodercli: unknown option `--hard`', 'PS C:\\wt\\agent-T-66>']
    })
    const runner = createOrcaRunner(host, { store: probeStore() })
    const out = await runner.pollDispatchFailures({ nowMs: baseMs + 5_000 })
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ taskId: 'T-66', paneKey: 't66', reason: 'cli_error' })
    expect(out[0].matched).toContain('unknown option')
    expect(out[0].excerpt).toContain('unknown option')
  })

  it('D29：真实报错形态（error: / CLI 名前缀）仍判 cli_error', async () => {
    for (const line of ["error: unknown option '--nope'", "qodercli: unknown option '--hard'"]) {
      const runner = createOrcaRunner(probeHost({ lines: [line] }), { store: probeStore() })
      const out = await runner.pollDispatchFailures({ nowMs: baseMs + 5_000 })
      expect(out).toHaveLength(1)
      expect(out[0]).toMatchObject({ reason: 'cli_error', matched: 'unknown option' })
    }
  })

  it('D29：launched 带非空 sessionId → 终端回显 unknown option 也不判失败，且不读终端（T-80 复现）', async () => {
    const host = probeHost({
      lines: ["  'unknown option',", "error: unknown option '--hard'"]
    })
    const runner = createOrcaRunner(host, {
      store: probeStore({ launchedPayload: { sessionId: 'sess-live-1' } })
    })
    await expect(runner.pollDispatchFailures({ nowMs: baseMs + 5_000 })).resolves.toEqual([])
    expect(host.terminal.read).not.toHaveBeenCalled()
  })

  it('D29：命中行是源码/长行（不含报错形态或超过 200 字符）→ 不判失败', async () => {
    const longSourceLine = `  const marker = 'unknown option' // ${'x'.repeat(200)}`
    for (const lines of [
      ["  'unknown option',"],
      [' * - 命中硬标记（unknown option / 无法识别 …）→ cli_error'],
      ['  /^[A-Za-z][\\w.+-]*\\s*:\\s*(?:error\\b|unknown option\\b)/i'],
      [`  for (const line of ["error: unknown option '--nope'"]) {`],
      [longSourceLine]
    ]) {
      const runner = createOrcaRunner(probeHost({ lines }), { store: probeStore() })
      await expect(runner.pollDispatchFailures({ nowMs: baseMs + 5_000 })).resolves.toEqual([])
    }
  })

  it('D29：windowMs ≤ 0 → 不读终端、不判定（运行期关闭）', async () => {
    const host = probeHost({ lines: ["error: unknown option '--nope'"] })
    const runner = createOrcaRunner(host, { store: probeStore() })
    await expect(
      runner.pollDispatchFailures({ nowMs: baseMs + 5_000, windowMs: 0 })
    ).resolves.toEqual([])
    await expect(
      runner.pollDispatchFailures({ nowMs: baseMs + 5_000, windowMs: -1 })
    ).resolves.toEqual([])
    expect(host.terminal.read).not.toHaveBeenCalled()
  })

  it('windows 命令未找到 / 中文无法识别 → 命中', async () => {
    for (const line of [
      "'qodercli' 不是内部或外部命令，也不是可运行的程序",
      '无法将“qodercli”项识别为 cmdlet、函数'
    ]) {
      const runner = createOrcaRunner(probeHost({ lines: [line] }), { store: probeStore() })
      const out = await runner.pollDispatchFailures({ nowMs: baseMs + 3_000 })
      expect(out).toHaveLength(1)
      expect(out[0].reason).toBe('cli_error')
    }
  })

  it('窗口内无事件但终端正常（stream-json system 行）→ 不误判', async () => {
    const host = probeHost({
      lines: [JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' })]
    })
    const runner = createOrcaRunner(host, { store: probeStore() })
    await expect(runner.pollDispatchFailures({ nowMs: baseMs + 5_000 })).resolves.toEqual([])
  })

  it('已有 agent 事件（headless_output）→ 不读终端也不误判', async () => {
    const host = probeHost({ lines: ['qodercli: unknown option `--hard`'] })
    const runner = createOrcaRunner(host, {
      store: probeStore({
        extraEvents: [
          {
            id: 2,
            taskId: 'T-66',
            kind: 'headless_output',
            payload: { text: '进展' },
            at: LAUNCHED_AT
          }
        ]
      })
    })
    await expect(runner.pollDispatchFailures({ nowMs: baseMs + 5_000 })).resolves.toEqual([])
    expect(host.terminal.read).not.toHaveBeenCalled()
  })

  it('读终端失败 → 不误判', async () => {
    const runner = createOrcaRunner(probeHost({ readThrows: true }), { store: probeStore() })
    await expect(runner.pollDispatchFailures({ nowMs: baseMs + 5_000 })).resolves.toEqual([])
  })

  it('超出窗口（elapsed > windowMs）→ 不判定、不读终端', async () => {
    const host = probeHost({ lines: ['qodercli: unknown option `--hard`'] })
    const runner = createOrcaRunner(host, { store: probeStore() })
    await expect(
      runner.pollDispatchFailures({ nowMs: baseMs + DISPATCH_FAILURE_WINDOW_MS + 1 })
    ).resolves.toEqual([])
    expect(host.terminal.read).not.toHaveBeenCalled()
  })

  it('已回到提示符（无 JSON 输出、仅提示符）→ 在 settled 之后命中 prompt_returned', async () => {
    const host = probeHost({ lines: ['qodercli --print ...', 'PS C:\\wt\\agent-T-66>'] })
    const runner = createOrcaRunner(host, { store: probeStore() })
    const out = await runner.pollDispatchFailures({ nowMs: baseMs + 20_000 })
    expect(out).toHaveLength(1)
    expect(out[0].reason).toBe('prompt_returned')
    // 仍在 settle 之前不按提示符判定（避免把启动初期的提示符误判成失败）
    const host2 = probeHost({ lines: ['qodercli --print ...', 'PS C:\\wt\\agent-T-66>'] })
    const runner2 = createOrcaRunner(host2, { store: probeStore() })
    await expect(runner2.pollDispatchFailures({ nowMs: baseMs + 3_000 })).resolves.toEqual([])
  })

  it('classifyDispatchFailure：纯函数口径（硬标记 / 正常 JSON / 提示符）', () => {
    expect(classifyDispatchFailure(['qodercli: unknown option x']).failed).toBe(true)
    // D29：源码里的标记字面量不满足报错形态 → 不算失败
    expect(classifyDispatchFailure(["  'unknown option',"]).failed).toBe(false)
    expect(classifyDispatchFailure([JSON.stringify({ type: 'system' })]).failed).toBe(false)
    expect(classifyDispatchFailure(['PS C:\\wt>'], { allowPrompt: true })).toMatchObject({
      failed: true,
      reason: 'prompt_returned'
    })
    expect(classifyDispatchFailure(['PS C:\\wt>']).failed).toBe(false)
    // 有 JSON 输出时即便尾部是提示符也不算派发失败（CLI 确实起来过）
    expect(
      classifyDispatchFailure([JSON.stringify({ type: 'system' }), 'PS C:\\wt>'], {
        allowPrompt: true
      }).failed
    ).toBe(false)
  })
})

/**
 * D58（真机波 11 §44）：宿主 `workspace.create` 对 prompt 另有 **≤4096 字符**的硬上限，
 * 与底座 B 的 `terminal.create` command 上限同值但不同性质。真机死状：
 * `launch_failed: host call "workspace.create" 失败 [invalid_params]: prompt: Too big: expected string to have <=4096 characters`
 * ——审计里 sentLength:4100 已经算出越界 4 字符却照发不误。这条护栏把判长搬到 applyFleetWrapUp
 * **之后**，能裁就裁（落 prompt.truncated 审计），裁到不可用就 fail-fast（§44.3：这类失败没有补救出口）。
 */
describe('D58 底座 A 的 workspace.create prompt 硬上限护栏', () => {
  const DIRECTIVE_LEN = FLEET_WRAP_UP_DIRECTIVE.length
  const LIMIT = HOST_WORKSPACE_PROMPT_MAX

  it('阶梯 1：wrap 后恰好 4096 → 原样放行、收尾指令保住、不写截断审计', async () => {
    const body = 'a'.repeat(LIMIT - DIRECTIVE_LEN) // 3935：正文安全线，拼完正好贴上限
    const plan = planWorkspacePromptDispatch(body)
    expect(plan).toMatchObject({
      reason: 'ok',
      rawLength: body.length,
      sentLength: LIMIT,
      limit: LIMIT,
      truncatedChars: 0,
      wrapUpRemoved: false
    })
    expect(plan.prompt).toBe(`${body}${FLEET_WRAP_UP_DIRECTIVE}`)
    const host = fakeHost()
    const store = fakeStore()
    await createOrcaRunner(host, { store }).launch({ ...TASK, prompt: body })
    const sent = host.workspace.create.mock.calls[0][0].prompt
    expect(sent.length).toBe(LIMIT)
    expect(sent).toContain(FLEET_WRAP_UP_MARKER)
    // D72 起 launch 总会落一条 worktree.deps；本用例的主题是「不写截断审计」，按 kind 过滤。
    expect(store.__audits().filter((entry) => entry.kind === 'prompt.truncated')).toEqual([])
  })

  it('阶梯 2：wrap 后 4100 → 去掉收尾指令发出，审计带 rawLength/sentLength/limit 三元组', async () => {
    const body = 'b'.repeat(LIMIT - DIRECTIVE_LEN + 4) // 3939 → 拼完 4100（真机 §44 的越界量）
    expect(`${body}${FLEET_WRAP_UP_DIRECTIVE}`.length).toBe(4100)
    const plan = planWorkspacePromptDispatch(body)
    expect(plan).toMatchObject({
      reason: 'prompt_limit',
      rawLength: 3939,
      sentLength: 3939,
      limit: LIMIT,
      truncatedChars: 0,
      wrapUpRemoved: true
    })
    expect(plan.prompt).toBe(body)
    // 调度器已拼过指令（真机派发链的形状）时同一档判定，rawLength 仍报**不含指令**的正文长度
    const pre = planWorkspacePromptDispatch(`${body}${FLEET_WRAP_UP_DIRECTIVE}`)
    expect(pre).toMatchObject({ reason: 'prompt_limit', rawLength: 3939, sentLength: 3939 })

    const host = fakeHost()
    const store = fakeStore()
    const task = { ...TASK, prompt: body }
    await createOrcaRunner(host, { store }).launch(task)
    const sent = host.workspace.create.mock.calls[0][0].prompt
    expect(sent.length).toBeLessThanOrEqual(LIMIT)
    expect(sent).not.toContain(FLEET_WRAP_UP_MARKER)
    expect(task.prompt).toBe(body) // 硬约束：任务行一个字都不动
    const audit = store.__audits().find((entry) => entry.kind === 'prompt.truncated')
    expect(audit.detail).toMatchObject({
      taskId: 'T-9',
      rawLength: 3939,
      sentLength: 3939,
      limit: LIMIT,
      via: 'workspace.create'
    })
  })

  it('预算算在 wrap 之后：正文 3990 看着安全，拼完 4151 仍被拦住', () => {
    const body = 'c'.repeat(3990)
    expect(body.length).toBeLessThan(LIMIT)
    expect(applyFleetWrapUp(body).text.length).toBe(3990 + DIRECTIVE_LEN)
    const plan = planWorkspacePromptDispatch(body)
    expect(plan.reason).toBe('prompt_limit')
    expect(plan.sentLength).toBe(3990)
    expect(plan.prompt).not.toContain(FLEET_WRAP_UP_MARKER)
  })

  it('阶梯 3：正文 6000（去指令仍超限）→ 裁到 4096 前缀并记 truncatedChars', async () => {
    const body = 'd'.repeat(6000)
    const plan = planWorkspacePromptDispatch(body)
    expect(plan.reason).toBe('prompt_truncated')
    expect(plan.prompt.length).toBe(LIMIT)
    expect(body.startsWith(plan.prompt)).toBe(true)
    expect(plan.truncatedChars).toBe(6000 - LIMIT)
    expect(plan.wrapUpRemoved).toBe(false)

    const host = fakeHost()
    const store = fakeStore()
    await createOrcaRunner(host, { store }).launch({ ...TASK, prompt: body })
    expect(host.workspace.create.mock.calls[0][0].prompt).toBe(plan.prompt)
    const audit = store.__audits().find((entry) => entry.kind === 'prompt.truncated')
    expect(audit.detail).toMatchObject({
      rawLength: 6000,
      sentLength: LIMIT,
      limit: LIMIT,
      truncatedChars: 6000 - LIMIT,
      via: 'workspace.create'
    })
  })

  it('阶梯下限 = 保留原文一半：8192 可裁，8193 起判不可用', () => {
    expect(WORKSPACE_PROMPT_MIN_KEEP_RATIO).toBe(0.5)
    expect(planWorkspacePromptDispatch('e'.repeat(2 * LIMIT)).reason).toBe('prompt_truncated')
    expect(planWorkspacePromptDispatch('e'.repeat(2 * LIMIT + 1)).reason).toBe('prompt_overflow')
  })

  it('阶梯 4：正文远超下限 → fail-fast，绝不触碰 host，文案点名 D22c 文件通道与缩长', async () => {
    const host = fakeHost()
    const store = fakeStore()
    const error = await createOrcaRunner(host, { store })
      .launch({ ...TASK, prompt: 'f'.repeat(10_000) })
      .catch((err) => err)
    expect(error).toBeInstanceOf(Error)
    expect(error.message).toMatch(/workspace\.create 的 prompt 硬上限 4096/)
    expect(error.message).toMatch(/briefPath 文件通道/)
    expect(error.message).toMatch(/agentKind:'qoder-cli'/)
    expect(error.message).toMatch(/缩短正文到 3935 字符以内/)
    expect(host.workspace.create).not.toHaveBeenCalled()
    expect(store.__audits()).toEqual([])
  })

  it('空 prompt 仍不发 prompt 字段（旧行为不破，越界判定不误伤短任务）', async () => {
    const host = fakeHost()
    await createOrcaRunner(host, { store: fakeStore() }).launch({ ...TASK, prompt: '' })
    expect('prompt' in host.workspace.create.mock.calls[0][0]).toBe(false)
  })

  it('底座 B 的命令行护栏不受影响：同一正文仍按 D15 阶梯、command ≤4096', () => {
    const body = 'g'.repeat(6000)
    const headless = planHeadlessDispatchPrompt({ ...TASK, agentKind: 'qoder-cli', prompt: body })
    expect(headless.reason).toBe('command_truncated')
    expect(headless.command.length).toBeLessThanOrEqual(HOST_TERMINAL_COMMAND_MAX)
    // 两条上限同值但各自独立取用：TUI 规划读的是 prompt 上限，无头读的是 command 上限
    expect(HOST_WORKSPACE_PROMPT_MAX).toBe(HOST_TERMINAL_COMMAND_MAX)
    expect(planWorkspacePromptDispatch(body).prompt.length).toBe(HOST_WORKSPACE_PROMPT_MAX)
  })
})

describe('D72：launch 接依赖通道（worktree.deps 落账）', () => {
  const norm = (p) => String(p).replace(/\\/g, '/')
  // F-729 §2.1：探针落点从包目录加深到包内那个文件，桩的后缀口径跟着走（ready 的判据变了，桩不能还按旧的装）。
  const PROBE_REL = `/${DEP_LINK_REL}/${DEP_PROBE_PACKAGE_FILE}`

  /**
   * 只按路径后缀判读的 depFs 桩（绝不碰真实文件系统），形状 = 「主仓装了探针包、工作树裸着」。
   * @param {{ probeVisible?: boolean, symlinkFail?: unknown, order?: string[] }} [script]
   */
  function depFsStub(script = {}) {
    const { probeVisible = true, symlinkFail = null, order = null } = script
    return {
      async stat(p) {
        const path = norm(p)
        if (/(agent-T-8|agent-T-9)$/.test(path)) return { isDirectory: () => true }
        if (path === `/repo/${DEP_LINK_REL}`) return { isDirectory: () => true }
        // 建链之后从工作树这侧探过去，看见的就是主仓那一份（探针包按后缀判，不建模整棵真实目录树）。
        if (path.endsWith(PROBE_REL)) {
          if (!probeVisible) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
          return { isDirectory: () => true }
        }
        throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
      },
      // 挂载点空着 ⇒ 走建链分支（已有同名条目的三种形状由 worktree-deps.test.mjs 逐条钉）。
      async lstat(p) {
        throw Object.assign(new Error(`ENOENT: ${norm(p)}`), { code: 'ENOENT' })
      },
      async symlink(target, link, type) {
        if (order) order.push('symlink')
        if (symlinkFail) throw symlinkFail
        this.linked = { target: norm(target), link: norm(link), type }
        return undefined
      },
      /** 建成的那条链（测试据此确认 target 指向主仓而不是别处）。 */
      linked: null
    }
  }

  /** 主仓 = /repo；git 只被问一次 common dir，多打就是要被看见。 */
  const depGit = async (_file, args) => {
    if (args.includes('--git-common-dir')) return { stdout: '/repo/.git\n' }
    throw new Error(`未预期的 git 子命令: ${args.join(' ')}`)
  }

  const listWith = (host, id, path, name) => {
    host.workspace.list = vi.fn(async () => ({
      workspaces: [
        { id, kind: 'worktree', name, path, branch: `fleet-agent/${name}`, hostId: 'local' }
      ],
      truncated: false
    }))
  }

  it('底座 A：建链成功 ⇒ depsReady 进返回值 + 落一条带 taskId 的 worktree.deps 审计', async () => {
    const host = fakeHost()
    listWith(host, 'identity:w9', 'C:\\wt\\agent-T-9', 'agent-T-9')
    const depFs = depFsStub()
    const store = fakeStore()
    const runner = createOrcaRunner(host, { store, execFile: depGit, depFs, depPlatform: 'win32' })
    const handle = await runner.launch(TASK)
    expect(handle.depsReady).toBe(true)
    expect(handle.depChannel.state).toBe('linked')
    expect(handle.depChannel.via).toBe('junction')
    expect(handle.depChannel.reason).toBe('channel_created_probe_visible')
    expect(norm(handle.depChannel.linkPath)).toBe('C:/wt/agent-T-9/node_modules')
    expect(norm(handle.depChannel.target)).toBe('/repo/node_modules')
    expect(depFs.linked).toEqual({
      target: '/repo/node_modules',
      link: 'C:/wt/agent-T-9/node_modules',
      type: 'junction'
    })
    const audit = store.__audits().find((entry) => entry.kind === DEP_CHANNEL_AUDIT_KIND)
    expect(audit).toBeTruthy()
    // taskId 是 fleet.why 按任务读审计的过滤键（worker/main.mjs 的 listAudits({ taskId })）。
    expect(audit.detail.taskId).toBe('T-9')
    expect(audit.detail.depsReady).toBe(true)
    expect(audit.detail.state).toBe('linked')
  })

  it('底座 B：通道建在 terminal.create 之前（无头 CLI 一起来就得有依赖）', async () => {
    const host = fakeHost()
    const order = []
    host.workspace.create = vi.fn(async () => ({ workspaceId: 'identity:wh8' }))
    listWith(host, 'identity:wh8', 'C:\\wt\\agent-T-8', 'agent-T-8')
    host.terminal.create = vi.fn(async () => {
      order.push('terminal.create')
      return { terminalId: 'term-h8' }
    })
    const runner = createOrcaRunner(host, {
      store: fakeStore(),
      execFile: depGit,
      depFs: depFsStub({ order }),
      depPlatform: 'linux'
    })
    const handle = await runner.launch({
      ...TASK,
      id: 'T-8',
      agentKind: 'qoder-cli',
      worktreeName: 'agent-T-8'
    })
    expect(handle.depsReady).toBe(true)
    expect(handle.depChannel.via).toBe('symlink')
    expect(order).toEqual(['symlink', 'terminal.create'])
  })

  it('建链失败绝不抛穿派发链：launch 照样成功，审计如实记 failed/symlink_failed', async () => {
    const host = fakeHost()
    listWith(host, 'identity:w9', 'C:\\wt\\agent-T-9', 'agent-T-9')
    const store = fakeStore()
    const runner = createOrcaRunner(host, {
      store,
      execFile: depGit,
      depFs: depFsStub({
        symlinkFail: Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
      }),
      depPlatform: 'win32'
    })
    const handle = await runner.launch(TASK)
    expect(handle.runId).toBe('identity:w9')
    expect(handle.depsReady).toBe(false)
    expect(handle.depChannel.state).toBe('failed')
    expect(handle.depChannel.reason).toBe('symlink_failed')
    expect(store.__audits().find((e) => e.kind === DEP_CHANNEL_AUDIT_KIND).detail.depsReady).toBe(
      false
    )
  })

  it('探针看不见（主仓有 node_modules 但没装 runner）⇒ 建链成功也不算 depsReady', async () => {
    const host = fakeHost()
    listWith(host, 'identity:w9', 'C:\\wt\\agent-T-9', 'agent-T-9')
    const runner = createOrcaRunner(host, {
      store: fakeStore(),
      execFile: depGit,
      depFs: depFsStub({ probeVisible: false }),
      depPlatform: 'win32'
    })
    const handle = await runner.launch(TASK)
    expect(handle.depChannel.state).toBe('linked')
    expect(handle.depsReady).toBe(false)
  })

  it('审计写失败不拖垮派发（appendAudit 抛错时 launch 仍返回完整结论）', async () => {
    const host = fakeHost()
    listWith(host, 'identity:w9', 'C:\\wt\\agent-T-9', 'agent-T-9')
    const store = fakeStore()
    store.appendAudit = async () => {
      throw new Error('库写不进去')
    }
    const runner = createOrcaRunner(host, {
      store,
      execFile: depGit,
      depFs: depFsStub(),
      depPlatform: 'win32'
    })
    const handle = await runner.launch(TASK)
    expect(handle.depsReady).toBe(true)
    expect(handle.depChannel.state).toBe('linked')
  })

  it('续跑不重复建链：resume 复用同一棵树，依赖结论只在 launch 落账', async () => {
    const host = fakeHost()
    const store = fakeStore({
      'T-9': [
        {
          id: 1,
          kind: 'launched',
          payload: { runId: 'identity:w9', paneKey: 'term-9', sessionId: 'sess-1' },
          at: '2026-12-09T00:00:00.000Z'
        }
      ]
    })
    const runner = createOrcaRunner(host, { store, execFile: depGit, depFs: depFsStub() })
    const handle = await runner.resume({ ...TASK, agentKind: 'qoder' })
    expect(handle).toEqual({ runId: 'identity:w9', paneKey: 'term-10' })
    expect(store.__audits().filter((e) => e.kind === DEP_CHANNEL_AUDIT_KIND)).toEqual([])
  })
})
