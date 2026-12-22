// worker/host/orca-host.mjs 回归测试：每个包装方法的透传、has=false 的报错文案、
// host.call 抛错时的错误包装（保留 code/retryable）。fake orca 形状对齐真实 worker API。

import { describe, expect, it, vi } from 'vitest'

import { createOrcaHost, OrcaHostCallError, OrcaHostUnsupportedMethodError } from './orca-host.mjs'

/**
 * fake orca：{ host: { call, has }, panels: { handle, post }, storage, secrets }。
 * @param {{ has?: (method: string) => boolean, call?: (method: string, params?: unknown) => Promise<unknown> }} [options]
 */
function fakeOrca(options = {}) {
  const call = options.call ?? (async (method, params) => ({ method, params }))
  const orca = {
    host: {
      call: vi.fn(call),
      ...(options.has === undefined ? {} : { has: vi.fn(options.has) })
    },
    panels: { handle: vi.fn(), post: vi.fn() },
    storage: { get: vi.fn(), set: vi.fn(), delete: vi.fn(), keys: vi.fn(), onDidChange: vi.fn() },
    secrets: { get: vi.fn(), set: vi.fn(), delete: vi.fn() },
    settings: { get: vi.fn(), set: vi.fn(), onDidChange: vi.fn() }
  }
  return { orca }
}

const METHODS_WITH_HAS_TRUE = () => () => true
const METHODS_WITH_HAS_FALSE = () => () => false

describe('createOrcaHost 透传', () => {
  it('workspace.list 透传方法名与 params（含 includeStatus）', async () => {
    const { orca } = fakeOrca({ has: METHODS_WITH_HAS_TRUE() })
    const host = createOrcaHost(orca)
    const result = await host.workspace.list({ includeStatus: true })
    expect(result).toEqual({ method: 'workspace.list', params: { includeStatus: true } })
    expect(orca.host.call).toHaveBeenCalledWith('workspace.list', { includeStatus: true })
    expect(orca.host.call).toHaveBeenCalledTimes(1)
  })

  it('workspace.list 可以不带 params 调用', async () => {
    const { orca } = fakeOrca({ has: METHODS_WITH_HAS_TRUE() })
    const host = createOrcaHost(orca)
    const result = await host.workspace.list()
    expect(result.params).toBeUndefined()
    expect(orca.host.call).toHaveBeenCalledWith('workspace.list', undefined)
  })

  it('workspace.create 透传 projectId/name/agent/prompt/setup/open', async () => {
    const { orca } = fakeOrca({ has: METHODS_WITH_HAS_TRUE() })
    const host = createOrcaHost(orca)
    const params = {
      projectId: 'p1',
      name: 'agent-T3',
      baseBranch: 'main',
      agent: 'claude',
      prompt: 'hi',
      setup: 'skip',
      open: false
    }
    const result = await host.workspace.create(params)
    expect(result).toEqual({ method: 'workspace.create', params })
  })

  it('agent.resume 透传 workspaceId/agent/sessionId', async () => {
    const { orca } = fakeOrca({ has: METHODS_WITH_HAS_TRUE() })
    const host = createOrcaHost(orca)
    const result = await host.agent.resume({
      workspaceId: 'w1',
      agent: 'claude',
      sessionId: 's-42'
    })
    expect(result).toEqual({
      method: 'agent.resume',
      params: { workspaceId: 'w1', agent: 'claude', sessionId: 's-42' }
    })
  })

  it('agents.list 透传（真实方法名是复数 agents.list；带/不带 workspaceId 两种）', async () => {
    const { orca } = fakeOrca({ has: METHODS_WITH_HAS_TRUE() })
    const host = createOrcaHost(orca)
    const focused = await host.agent.list()
    const perWorkspace = await host.agent.list({ workspaceId: 'identity:abc' })
    expect(focused).toEqual({ method: 'agents.list', params: undefined })
    expect(perWorkspace).toEqual({ method: 'agents.list', params: { workspaceId: 'identity:abc' } })
  })

  it('terminal.create / terminal.sendText / terminal.read 透传（真实名是 terminal.sendText，不是 terminal.send）', async () => {
    const { orca } = fakeOrca({ has: METHODS_WITH_HAS_TRUE() })
    const host = createOrcaHost(orca)
    expect(await host.terminal.create({ workspaceId: 'w1', command: 'qodercli --print' })).toEqual({
      method: 'terminal.create',
      params: { workspaceId: 'w1', command: 'qodercli --print' }
    })
    expect(await host.terminal.sendText({ terminalId: 't1', text: 'hi', enter: true })).toEqual({
      method: 'terminal.sendText',
      params: { terminalId: 't1', text: 'hi', enter: true }
    })
    expect(await host.terminal.read({ terminalId: 't1', maxLines: 50 })).toEqual({
      method: 'terminal.read',
      params: { terminalId: 't1', maxLines: 50 }
    })
    // sendText 之前先 terminal.focus（宿主只让向「当前活动 worktree」的终端送字，见 sendText 注释）。
    expect(orca.host.call).toHaveBeenNthCalledWith(2, 'terminal.focus', { terminalId: 't1' })
    expect(orca.host.call).toHaveBeenNthCalledWith(3, 'terminal.sendText', {
      terminalId: 't1',
      text: 'hi',
      enter: true
    })
  })

  it('terminal.sendText：撞上活动 worktree 两道门时等一拍重试一次，其它错误直接上抛', async () => {
    const calls = []
    const gate = (text) => {
      const error = new Error(text)
      error.code = 'action_failed'
      return error
    }
    const { orca } = fakeOrca({
      has: METHODS_WITH_HAS_TRUE(),
      call: async (method) => {
        calls.push(method)
        if (method === 'terminal.sendText' && calls.filter((m) => m === method).length === 1) {
          throw gate('terminal is outside the active worktree')
        }
        return { method, accepted: true }
      }
    })
    const host = createOrcaHost(orca)
    await expect(
      host.terminal.sendText({ terminalId: 't1', text: 'x', enter: true })
    ).resolves.toEqual({
      method: 'terminal.sendText',
      accepted: true
    })
    expect(calls).toEqual(['terminal.focus', 'terminal.sendText', 'terminal.sendText'])

    const retry = []
    const other = fakeOrca({
      has: METHODS_WITH_HAS_TRUE(),
      call: async (method) => {
        retry.push(method)
        if (method === 'terminal.focus') {
          throw new Error('no window')
        }
        if (method === 'terminal.sendText') {
          throw gate('text must be 1..4096 characters')
        }
        return { method }
      }
    })
    const host2 = createOrcaHost(other.orca)
    await expect(host2.terminal.sendText({ terminalId: 't1', text: 'x' })).rejects.toThrow(
      /1..4096/
    )
    // 聚焦失败被吞掉；非门控错误不重试（否则 agent 会收到两条同样的文本）。
    expect(retry).toEqual(['terminal.focus', 'terminal.sendText'])
  })

  it('agent.listSessions 透传 workspaceId/limit（F-303 TUI token 采集的数据源，方法名是单数 agent.）', async () => {
    const { orca } = fakeOrca({ has: METHODS_WITH_HAS_TRUE() })
    const host = createOrcaHost(orca)
    expect(await host.agent.listSessions({ workspaceId: 'identity:w9', limit: 200 })).toEqual({
      method: 'agent.listSessions',
      params: { workspaceId: 'identity:w9', limit: 200 }
    })
    expect(await host.agent.listSessions()).toEqual({
      method: 'agent.listSessions',
      params: undefined
    })
  })

  it('terminal.close 透传 terminalId（runner.cancel / pause 终止在跑进程的唯一出口）', async () => {
    const { orca } = fakeOrca({ has: METHODS_WITH_HAS_TRUE() })
    const host = createOrcaHost(orca)
    expect(await host.terminal.close({ terminalId: 't1' })).toEqual({
      method: 'terminal.close',
      params: { terminalId: 't1' }
    })
    expect(orca.host.call).toHaveBeenCalledWith('terminal.close', { terminalId: 't1' })
  })

  it('notifications.show 透传 title/body', async () => {
    const { orca } = fakeOrca({ has: METHODS_WITH_HAS_TRUE() })
    const host = createOrcaHost(orca)
    const result = await host.notifications.show({ title: 'Fleet', body: 'T-3 完成' })
    expect(result).toEqual({
      method: 'notifications.show',
      params: { title: 'Fleet', body: 'T-3 完成' }
    })
  })

  it('host.has 透传给诊断用 has()', () => {
    const { orca } = fakeOrca({ has: (method) => method === 'workspace.list' })
    const host = createOrcaHost(orca)
    expect(host.has('workspace.list')).toBe(true)
    expect(host.has('agent.resume')).toBe(false)
  })
})

describe('createOrcaHost feature 探测（host.has=false）', () => {
  it('所有包装方法在 has=false 时抛 OrcaHostUnsupportedMethodError，且不触碰 host.call', async () => {
    const { orca } = fakeOrca({ has: METHODS_WITH_HAS_FALSE() })
    const host = createOrcaHost(orca)
    const attempts = [
      () => host.workspace.list({}),
      () => host.workspace.create({ projectId: 'p1' }),
      () => host.agent.resume({ workspaceId: 'w1', agent: 'claude', sessionId: 's1' }),
      () => host.agent.list({}),
      () => host.agent.listSessions({ workspaceId: 'w1' }),
      () => host.terminal.create({ workspaceId: 'w1' }),
      () => host.terminal.sendText({ terminalId: 't1', text: 'x' }),
      () => host.terminal.read({ terminalId: 't1' }),
      () => host.terminal.close({ terminalId: 't1' }),
      () => host.notifications.show({ title: 't' })
    ]
    for (const attempt of attempts) {
      await expect(attempt()).rejects.toBeInstanceOf(OrcaHostUnsupportedMethodError)
    }
    expect(orca.host.call).not.toHaveBeenCalled()
  })

  it('报错文案带方法名、host.has=false、since 与 capability 提示', async () => {
    const { orca } = fakeOrca({ has: METHODS_WITH_HAS_FALSE() })
    const host = createOrcaHost(orca)
    const error = await host.workspace.create({ projectId: 'p1' }).catch((e) => e)
    expect(error).toBeInstanceOf(OrcaHostUnsupportedMethodError)
    expect(error.message).toContain('workspace.create')
    expect(error.message).toContain('host.has=false')
    expect(error.message).toContain('1.8')
    expect(error.message).toContain('workspace:create')
    expect(error.method).toBe('workspace.create')
  })

  it('agent.listSessions 在旧宿主（host API <1.9 / 未声明 history:read）报错点名版本与 capability', async () => {
    const { orca } = fakeOrca({ has: METHODS_WITH_HAS_FALSE() })
    const host = createOrcaHost(orca)
    const error = await host.agent.listSessions({ workspaceId: 'w1' }).catch((e) => e)
    expect(error).toBeInstanceOf(OrcaHostUnsupportedMethodError)
    expect(error.method).toBe('agent.listSessions')
    expect(error.message).toContain('1.9')
    expect(error.message).toContain('history:read')
  })

  it('since 0 的方法（terminal.sendText / notifications.show）报错不含 host API 版本提示', async () => {
    const { orca } = fakeOrca({ has: METHODS_WITH_HAS_FALSE() })
    const host = createOrcaHost(orca)
    const error = await host.terminal.sendText({ terminalId: 't1', text: 'x' }).catch((e) => e)
    expect(error.message).toContain('terminal.sendText')
    expect(error.message).toContain('host.has=false')
    expect(error.message).not.toContain('1.0')
  })
})

describe('createOrcaHost 错误包装', () => {
  it('host.call 抛错时包装为 OrcaHostCallError：消息含方法名、原消息与 [code]', async () => {
    const cause = Object.assign(new Error('plugin does not have the "agent:launch" capability'), {
      code: 'capability_denied'
    })
    const { orca } = fakeOrca({
      has: METHODS_WITH_HAS_TRUE(),
      call: async () => {
        throw cause
      }
    })
    const host = createOrcaHost(orca)
    const error = await host.agent
      .resume({ workspaceId: 'w1', agent: 'claude', sessionId: 's1' })
      .catch((e) => e)
    expect(error).toBeInstanceOf(OrcaHostCallError)
    expect(error.message).toContain('agent.resume')
    expect(error.message).toContain('[capability_denied]')
    expect(error.message).toContain('plugin does not have the "agent:launch" capability')
    expect(error.method).toBe('agent.resume')
    expect(error.code).toBe('capability_denied')
    expect(error.cause).toBe(cause)
  })

  it('保留宿主错误的 retryable/retryAfterMs', async () => {
    const cause = Object.assign(new Error('too many posts'), {
      code: 'rate_limited',
      retryable: true,
      retryAfterMs: 1200
    })
    const { orca } = fakeOrca({
      has: METHODS_WITH_HAS_TRUE(),
      call: async () => {
        throw cause
      }
    })
    const host = createOrcaHost(orca)
    const error = await host.agent.list().catch((e) => e)
    expect(error.retryable).toBe(true)
    expect(error.retryAfterMs).toBe(1200)
    expect(error.code).toBe('rate_limited')
  })

  it('非 Error 抛出物（字符串/对象）也安全包装', async () => {
    const { orca } = fakeOrca({
      has: METHODS_WITH_HAS_TRUE(),
      call: async () => {
        throw 'boom'
      }
    })
    const host = createOrcaHost(orca)
    const error = await host.workspace.list({}).catch((e) => e)
    expect(error).toBeInstanceOf(OrcaHostCallError)
    expect(error.message).toContain('boom')
    expect(error.message).toContain('workspace.list')
  })
})

describe('createOrcaHost 健壮性', () => {
  it('宿主没有 host.has（旧宿主/测试桩）时跳过探测直接透传', async () => {
    const { orca } = fakeOrca({ has: METHODS_WITH_HAS_TRUE() })
    delete orca.host.has
    const host = createOrcaHost(orca)
    expect(host.has('anything')).toBe(true)
    const result = await host.notifications.show({ title: 'hello' })
    expect(result.method).toBe('notifications.show')
  })

  it('orca 没有 host.call 时构造抛 TypeError', () => {
    expect(() => createOrcaHost({})).toThrow(TypeError)
    expect(() => createOrcaHost({ host: {} })).toThrow(TypeError)
    expect(() => createOrcaHost(undefined)).toThrow(TypeError)
  })
})

describe('createOrcaHost terminal.sendText 撞门轮询预算（F-730）', () => {
  const GATE_ONE = 'terminal is outside the active worktree'
  const GATE_TWO = 'no active worktree is available for terminal input'

  /**
   * 「前 gates 次 sendText 撞门、之后按 outcome 放行」的 fake 宿主，外加零耗时的 sleep 注入
   * （否则预算耗尽那一例要真等 3.6s）。asked 记每次送来的 text，written 记宿主真正落笔的文本——
   * 宿主侧两道门都抛在 sendTerminalText 之前（plugin-host-method-bindings.ts:199-212），
   * 所以撞门那几次不该进 written。
   * @param {{ gates: number, outcome?: 'accepted'|'refused', message?: string, focusFails?: boolean }} spec
   */
  function gatingHost(spec) {
    const { gates, outcome = 'accepted', message = GATE_ONE, focusFails = false } = spec
    const asked = []
    const written = []
    const slept = []
    const { orca } = fakeOrca({
      has: METHODS_WITH_HAS_TRUE(),
      call: async (method, params) => {
        if (method === 'terminal.focus') {
          if (focusFails) throw new Error('no window')
          return { focused: true }
        }
        if (method === 'terminal.sendText') {
          asked.push(String(params.text))
          if (asked.length <= gates) {
            throw Object.assign(new Error(message), { code: 'action_failed' })
          }
          written.push(String(params.text))
          return { accepted: outcome === 'accepted' }
        }
        throw new Error(`fake 宿主没有方法 ${method}`)
      }
    })
    const host = createOrcaHost(orca, {
      sendGateSleepMs: async (ms) => {
        slept.push(ms)
      }
    })
    return { orca, host, asked, written, slept }
  }

  // 4000/400 写死在断言里而不是 import 常量：改这两个数得是一次有人看见的决定。
  const STEP_MS = 400
  const maxRetries = Math.ceil(4000 / STEP_MS) - 1

  it('连续撞门 4 次后放行：调 5 次、text 每次都相同、宿主只落笔一份', async () => {
    const { host, asked, written, slept } = gatingHost({ gates: 4 })
    await expect(
      host.terminal.sendText({ terminalId: 't1', text: 'PROMPT', enter: true })
    ).resolves.toEqual({ accepted: true })
    expect(asked).toEqual(['PROMPT', 'PROMPT', 'PROMPT', 'PROMPT', 'PROMPT'])
    expect(written).toEqual(['PROMPT'])
    expect(slept).toEqual(new Array(4).fill(STEP_MS))
  })

  it('另一道门 no active worktree is available 同样进入轮询', async () => {
    const { host, asked, written } = gatingHost({ gates: 3, message: GATE_TWO })
    await expect(host.terminal.sendText({ terminalId: 't1', text: 'P' })).resolves.toEqual({
      accepted: true
    })
    expect(asked).toHaveLength(4)
    expect(written).toEqual(['P'])
  })

  it('预算耗尽仍撞门：保留宿主原句上抛并点名重试次数与预算，且总等待不超预算', async () => {
    const { host, asked, written, slept } = gatingHost({ gates: Number.POSITIVE_INFINITY })
    const error = await host.terminal
      .sendText({ terminalId: 't1', text: 'P', enter: true })
      .catch((e) => e)
    expect(error).toBeInstanceOf(Error)
    expect(error.message).toContain(GATE_ONE)
    expect(error.message).toContain(`已重试 ${maxRetries} 次`)
    expect(error.message).toContain('4000ms')
    expect(error.cause).toBeInstanceOf(Error)
    // 首发 + maxRetries 次重试；末次撞门直接抛，不再空等一拍 ⇒ 等待总和不超 4000ms 预算。
    expect(asked).toHaveLength(maxRetries + 1)
    expect(written).toEqual([])
    expect(slept).toEqual(new Array(maxRetries).fill(STEP_MS))
    expect(slept.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(4000)
  })

  it('宿主返回 accepted:false（没抛异常）时绝不重发：一次调用、零等待', async () => {
    const { host, asked, written, slept } = gatingHost({ gates: 0, outcome: 'refused' })
    await expect(host.terminal.sendText({ terminalId: 't1', text: 'P' })).resolves.toEqual({
      accepted: false
    })
    expect(asked).toEqual(['P'])
    expect(written).toEqual(['P'])
    expect(slept).toEqual([])
  })

  it('terminal.focus 抛不可用时照旧吞掉，sendText 仍按预算轮询', async () => {
    const { orca, host, asked, slept } = gatingHost({ gates: 2, focusFails: true })
    await expect(host.terminal.sendText({ terminalId: 't1', text: 'P' })).resolves.toEqual({
      accepted: true
    })
    expect(orca.host.call.mock.calls.map(([method]) => method)).toEqual([
      'terminal.focus',
      'terminal.sendText',
      'terminal.sendText',
      'terminal.sendText'
    ])
    expect(asked).toHaveLength(3)
    expect(slept).toHaveLength(2)
  })

  it('非门错误（host call 失败 [capability_missing]）立即上抛，不进入轮询', async () => {
    const { orca } = fakeOrca({
      has: METHODS_WITH_HAS_TRUE(),
      call: async (method) => {
        if (method === 'terminal.focus') return { focused: true }
        throw Object.assign(new Error('no such capability'), { code: 'capability_missing' })
      }
    })
    const host = createOrcaHost(orca, { sendGateSleepMs: async () => {} })
    const error = await host.terminal.sendText({ terminalId: 't1', text: 'P' }).catch((e) => e)
    expect(error).toBeInstanceOf(OrcaHostCallError)
    expect(error.message).toContain('host call "terminal.sendText" 失败 [capability_missing]')
    expect(orca.host.call).toHaveBeenCalledTimes(2)
  })
})
