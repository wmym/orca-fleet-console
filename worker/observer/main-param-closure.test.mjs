// F-744 §3：五个「整段丢掉 input」的面接上未知键闭集闸后的回归格。
//
// 装配路子照 worker/observer/main-wiring.test.mjs（fake orca + 注入不存在模块地址 + 放大轮询），
// 清 token 那段的 secrets/storage 替身照 worker/secrets-clear.test.mjs（真删的内存 vault，才能数
// 出 delete 有没有被调）。本文件只读那两个格子，一行都不改。
//
// 四刀各自红在哪条：删掉某面的 assertParamKeys 调用 → §3.1 那条面名用例红；空载荷也判未知 →
// §3.3 红；把 clearGithubToken 的闸挪到 secrets.delete 之后 → §3.4 红；把值拼进错误消息 → §3.2
// 的哨兵断言红。
//
// F-751 §2.3 另起一张 KEYED 表接五个「真的读 input」的面（command / diff / why / reportMetric /
// setGithubToken），不塞进上面的 FIVE：那张表被 §3.3 的「空载荷三态放行」逐面复用，而这四面
// 对必填键本来就有值域校验，{} 该抛原文案而不是放行。KEYED 的合法载荷把每面 allowed 的键**全带上**，
// 所以清单少一个键就有一条放行用例红——只断「未知键被拒」的闸，换错 allowed 也全绿。

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import activate, { createInMemoryFleetStore } from '../main.mjs'
import { GITHUB_TOKEN_SECRET_KEY, REQUESTS } from '../../shared/fleet-protocol.mjs'
import {
  assertParamKeys,
  COMMAND_PARAM_KEYS,
  DIFF_PARAM_KEYS,
  METRIC_PARAM_KEYS,
  NO_PARAM_KEYS,
  TOKEN_PARAM_KEYS,
  unknownParamKeys,
  WHY_PARAM_KEYS
} from '../../shared/param-keys.mjs'

const MISSING_MODULE_URL = new URL('./__definitely_missing_module__.mjs', import.meta.url)
const pluginDir = resolve(import.meta.dirname, '..', '..')

/** 可搜哨兵值：它出现在任何错误消息里都说明闸把值回显了（值可能是凭据，D49）。 */
const SENTINEL = 'SENTINEL-VALUE-MUST-NOT-LEAK'
const BOGUS = 'bogusKeyShouldBeRejected'

/** 本单接闸的五个面（短名 + 注册用的请求面名）。 */
const FIVE = [
  ['fleet.snapshot', REQUESTS.snapshot],
  ['fleet.secretsProbe', REQUESTS.secretsProbe],
  ['fleet.githubTokenStatus', REQUESTS.githubTokenStatus],
  ['fleet.clearGithubToken', REQUESTS.clearGithubToken],
  ['fleet.prMap', REQUESTS.prMap]
]

/** F-751 假 PAT（形状合规、内容无意义，同 worker/secrets-clear.test.mjs）。 */
const FAKE_PAT = `${'ghp_'}${'c'.repeat(36)}`

/**
 * F-751 §2.3 新接闸的五个面：[协议键名, 面名, allowed 清单, 合法载荷, 空载荷的原值域文案]。
 * 合法载荷带上 allowed 的**每一个**键——清单少一个键即有一条 §2.3-2 红（只断拒未知键，换错清单全绿）。
 */
const KEYED = [
  [
    'command',
    REQUESTS.command,
    COMMAND_PARAM_KEYS,
    { command: 'fleet.openBoard', args: { workspaceId: 'w-1', path: 'board.fleet' } },
    '未知命令'
  ],
  ['diff', REQUESTS.diff, DIFF_PARAM_KEYS, { taskId: 'T-1', page: 2 }, 'taskId 必须是非空字符串'],
  [
    'why',
    REQUESTS.why,
    WHY_PARAM_KEYS,
    { taskId: 'T-1', runId: 'run-a' },
    'taskId 必须是非空字符串'
  ],
  [
    'reportMetric',
    REQUESTS.reportMetric,
    METRIC_PARAM_KEYS,
    { name: 'first-frame-ms', ms: 42 },
    'name 只能是'
  ],
  [
    'setGithubToken',
    REQUESTS.setGithubToken,
    TOKEN_PARAM_KEYS,
    { token: FAKE_PAT },
    'token 形状不合格'
  ]
]

/** 现读 worker/main.mjs 里某个面的 handler 体（注册行 → 下一个 panels.handle）。 */
function handlerBodyOf(source, faceKey) {
  const marker = `panels.handle(REQUESTS.${faceKey},`
  const start = source.indexOf(marker)
  expect(start, `worker/main.mjs 里找不到 ${marker}`).toBeGreaterThan(-1)
  const next = source.indexOf('panels.handle(', start + 1)
  return source.slice(start, next === -1 ? source.length : next)
}

/** handler 体里真读到的 `params.<k>`（按出现顺序去重；前置负向断言避开 `x.params.k` 那种点号链）。 */
function paramsReadIn(body) {
  const keys = []
  for (const match of body.matchAll(/(?:^|[^.\w])params\.([A-Za-z_$][\w$]*)/g)) {
    if (!keys.includes(match[1])) keys.push(match[1])
  }
  return keys
}

/**
 * fake orca + 内存 store。secrets.delete 是**可数**的真删替身：§3.4 次序闸靠它证明
 * 「键拼错了却把 token 删了」没有发生。`overrides` 透传给 activate（F-751 的 diff 面注入读数器）。
 */
async function boot(overrides = {}) {
  const handlers = new Map()
  const vault = new Map([[GITHUB_TOKEN_SECRET_KEY, `ghp_${SENTINEL}`]])
  const kv = new Map()
  const secretsDelete = vi.fn(async (key) => {
    vault.delete(key)
  })
  const orca = {
    api: { major: 1, minor: 12 },
    host: {
      call: vi.fn(async (method) => {
        if (method === 'secrets.protection') return { status: 'os-keyring' }
        if (method === 'workspace.list') return { workspaces: [], truncated: false }
        if (method === 'agents.list') return { agents: [] }
        return {}
      }),
      has: vi.fn(() => true)
    },
    panels: {
      handle: vi.fn((name, handler) => handlers.set(name, handler)),
      post: vi.fn()
    },
    events: { on: vi.fn() },
    storage: {
      get: vi.fn(async () => null),
      set: vi.fn(),
      delete: vi.fn(),
      keys: vi.fn(async () => []),
      onDidChange: vi.fn()
    },
    secrets: {
      get: vi.fn(async (key) => vault.get(key) ?? null),
      set: vi.fn(async (key, value) => vault.set(key, value)),
      delete: secretsDelete
    }
  }
  const store = createInMemoryFleetStore()
  store.kvGet = vi.fn(async (key) => kv.get(key) ?? null)
  store.kvSet = vi.fn(async (key, value) => {
    kv.set(key, value)
  })
  const ctx = await activate(orca, {
    store,
    schedulerModuleUrl: MISSING_MODULE_URL,
    pollIntervalMs: 3_600_000,
    ...overrides
  })
  return { handlers, vault, secretsDelete, store, orca, stop: () => ctx.observer.stop() }
}

/** 调用处理器并返回它抛出的错误消息（没抛则返回 null）。 */
async function messageOfRejection(handler, params) {
  try {
    await handler(params)
    return null
  } catch (cause) {
    return cause instanceof Error ? cause.message : String(cause)
  }
}

describe('F-744 §3.6 反「假绿」锚：五个面确实已注册', () => {
  it('fake.handlers.get(REQUESTS.x) 对五个面都是函数（否则 §3.1 红在「不是函数」而不是闸）', async () => {
    const { handlers, stop } = await boot()
    try {
      for (const [face, key] of FIVE) {
        expect(handlers.get(key), `${face} 没注册成函数`).toBeTypeOf('function')
      }
    } finally {
      stop()
    }
  })
})

describe('F-744 §3.1 + §3.2 五个面拒未知键，且只点名键名', () => {
  for (const [face, key] of FIVE) {
    it(`${face}：未知键被拒，文案含面名与键名、不含哨兵值`, async () => {
      const { handlers, stop } = await boot()
      try {
        const message = await messageOfRejection(
          handlers.get(key),
          /** @type {Record<string, unknown>} */ ({ [BOGUS]: SENTINEL })
        )
        expect(message, `${face} 没有拒绝未知键（仍是整段丢掉 input）`).not.toBeNull()
        expect(message).toContain(face)
        expect(message).toContain(BOGUS)
        expect(message).not.toContain(SENTINEL)
      } finally {
        stop()
      }
    })
  }
})

describe('F-744 §3.3 空载荷三态放行（存量 55 处 {} 调用点的下限）', () => {
  for (const [face, key] of FIVE) {
    it(`${face}：undefined / null / {} 都照常返回读数`, async () => {
      const { handlers, stop } = await boot()
      try {
        for (const payload of [undefined, null, {}]) {
          const message = await messageOfRejection(handlers.get(key), payload)
          expect(message, `${face} 拒了空载荷 ${JSON.stringify(payload) ?? 'undefined'}`).toBeNull()
          const out = await handlers.get(key)(payload)
          if (key === REQUESTS.snapshot) expect(out).toHaveProperty('tasks')
          else expect(out.ok).toBe(true)
        }
      } finally {
        stop()
      }
    })
  }
})

describe('F-744 §3.4 写面次序闸：拒绝必须早于任何 secrets.delete', () => {
  it('clearGithubToken 传未知键时 secrets.delete 调用数为 0，vault 里那条还在', async () => {
    const { handlers, vault, secretsDelete, stop } = await boot()
    try {
      const message = await messageOfRejection(handlers.get(REQUESTS.clearGithubToken), {
        [BOGUS]: SENTINEL
      })
      expect(message).toContain(REQUESTS.clearGithubToken)
      expect(secretsDelete.mock.calls, '闸排到了 delete 之后').toHaveLength(0)
      expect(vault.has(GITHUB_TOKEN_SECRET_KEY), '未知键竟然把 token 删了').toBe(true)
    } finally {
      stop()
    }
  })

  it('对照：合法空载荷仍照常清除，证明上一条不是因为面坏了才没调 delete', async () => {
    const { handlers, vault, secretsDelete, stop } = await boot()
    try {
      const out = await handlers.get(REQUESTS.clearGithubToken)({})
      expect(out.ok).toBe(true)
      expect(secretsDelete.mock.calls).toHaveLength(1)
      expect(vault.has(GITHUB_TOKEN_SECRET_KEY)).toBe(false)
    } finally {
      stop()
    }
  })
})

describe('F-744 §3.5 收集器本体 unknownParamKeys', () => {
  it('重复键去重、乱序键字典序、非对象载荷返回 []', () => {
    expect(unknownParamKeys({ z: 1, a: 2, q: 3, b: 4 }, ['a'])).toEqual(['b', 'q', 'z'])
    expect(
      unknownParamKeys({ same: 1, other: 2, sameAgain: 3 }, ['sameAgain', 'other', 'same'])
    ).toEqual([])
    for (const empty of [undefined, null, 0, '', 'fleet', true]) {
      expect(unknownParamKeys(empty, NO_PARAM_KEYS), String(empty)).toEqual([])
    }
  })

  it('如实记录既有盲区：symbol 键不在 Object.keys 的结果里（本单不修，见 brief §5）', () => {
    const hidden = Symbol('symbol-keyed-secret')
    expect(unknownParamKeys({ [hidden]: SENTINEL, plain: 'y' }, NO_PARAM_KEYS)).toEqual(['plain'])
  })
})

describe('F-744 评审侧补口：allowed 传成非数组必须抛，不许静默放行', () => {
  // 这一口是 brief 留的洞（§5 没规定 allowed 的形状）。字符串 allowed 会让 `known.includes`
  // 退化成子串匹配——`allowed='taskId'` 时 task/Id/d 全被当合法键，比不接闸更坏。
  it('字符串 allowed 遇子串键：抛 TypeError，而不是 accept', () => {
    for (const params of [{ task: 1 }, { Id: 1 }, { d: 1 }, { taskId: 1 }]) {
      expect(() => unknownParamKeys(params, 'taskId')).toThrow(TypeError)
    }
  })

  it('字符串 allowed 遇完全不搭的键：抛的是 TypeError，不是 list.join 崩栈', () => {
    expect(() => unknownParamKeys({ zz: 1 }, 'taskId')).toThrow(TypeError)
    expect(() =>
      assertParamKeys({ face: 'fleet.x', params: { zz: 1 }, allowed: 'taskId' })
    ).toThrow(/allowed 须是数组/)
  })

  it('Set / 数字 allowed 同样当场抛（有 includes 没 join 的那类对象也拦住）', () => {
    expect(() => unknownParamKeys({ taskId: 1 }, new Set(['taskId']))).toThrow(TypeError)
    expect(() => unknownParamKeys({ taskId: 1 }, 7)).toThrow(TypeError)
    expect(() => assertParamKeys({ face: 'fleet.x', params: {}, allowed: new Set(['a']) })).toThrow(
      TypeError
    )
  })

  it('不传 / 传 null 仍等价于 NO_PARAM_KEYS（存量五面的调用形状不受影响）', () => {
    expect(unknownParamKeys({ a: 1 })).toEqual(['a'])
    expect(unknownParamKeys({ a: 1 }, null)).toEqual(['a'])
    expect(unknownParamKeys({}, undefined)).toEqual([])
    expect(() => assertParamKeys({ face: 'fleet.x', params: {} })).not.toThrow()
  })
})

describe('F-744 §3.7 叶子纯度', () => {
  /** 取一份源码里的静态说明符（`from '…'` / `import '…'`）。 */
  function specifiersOf(source) {
    return [...source.matchAll(/(?:from|^\s*import)\s*['"]([^'"]+)['"]/gm)].map((m) => m[1])
  }

  it('shared/param-keys.mjs 的相对 import 数为 0', () => {
    const source = readFileSync(resolve(pluginDir, 'shared/param-keys.mjs'), 'utf8')
    const relative = specifiersOf(source).filter((spec) => spec.startsWith('.'))
    expect(relative).toEqual([])
  })

  it('worker/main.mjs 确实引用了这个叶子', () => {
    const source = readFileSync(resolve(pluginDir, 'worker/main.mjs'), 'utf8')
    expect(specifiersOf(source)).toContain('../shared/param-keys.mjs')
    expect(source).toContain('assertParamKeys({ face: REQUESTS.snapshot')
  })
})

describe('F-751 §2.3-1 五个读 input 的面拒未知键（删掉某面的闸 → 只有那一条红）', () => {
  for (const [, face, , legal] of KEYED) {
    it(`${face}：未知键被拒，文案含面名与键名、不含哨兵值`, async () => {
      const { handlers, stop } = await boot()
      try {
        const message = await messageOfRejection(handlers.get(face), {
          ...legal,
          [BOGUS]: SENTINEL
        })
        expect(message, `${face} 没有拒绝未知键（多余键仍在静默蒸发）`).not.toBeNull()
        expect(message).toContain(face)
        expect(message).toContain(BOGUS)
        expect(message).not.toContain(SENTINEL)
      } finally {
        stop()
      }
    })
  }
})

describe('F-751 §2.3-2 合法载荷确实放行（allowed 清单身份的钉子）', () => {
  it('fleet.command：command 与 args 都到位，请求真走到 commands.mjs 的 openBoard', async () => {
    const { handlers, stop } = await boot()
    try {
      const out = await handlers.get(REQUESTS.command)(KEYED[0][3])
      expect(out).toMatchObject({ ok: true, command: 'fleet.openBoard' })
    } finally {
      stop()
    }
  })

  it('fleet.diff：taskId 解析出的任务与 page 一起交到底层读数器', async () => {
    const seen = []
    const { handlers, store, stop } = await boot({
      gitDiff: {
        getDiff: async (task, opts) => {
          seen.push({ taskId: task.id, page: opts?.page })
          return { page: opts?.page, patch: '' }
        }
      }
    })
    try {
      await store.createTask({ title: '闸', prompt: 'p', projectId: 'alpha' })
      const out = await handlers.get(REQUESTS.diff)(KEYED[1][3])
      expect(seen).toEqual([{ taskId: 'T-1', page: 2 }])
      expect(out.patch).toBe('')
    } finally {
      stop()
    }
  })

  it('fleet.why：runId 真把时间线收窄到该 run（清单少了 runId 这一条就红）', async () => {
    const { handlers, store, stop } = await boot()
    try {
      await store.createTask({ title: '闸', prompt: 'p', projectId: 'alpha' })
      await store.appendEvent('T-1', 'launched', { paneKey: 'term-1' }, { runId: 'run-a' })
      await store.appendEvent('T-1', 'output', { text: '另一个 run 的进度' }, { runId: 'run-b' })
      const out = await handlers.get(REQUESTS.why)(KEYED[2][3])
      expect(out.taskId).toBe('T-1')
      expect(
        out.chain.filter((entry) => entry.source === 'event').map((entry) => entry.kind)
      ).toEqual(['launched'])
      expect(JSON.stringify(out.chain)).not.toContain('另一个 run 的进度')
    } finally {
      stop()
    }
  })

  it('fleet.reportMetric：name 与 ms 一起落进 board.metric 审计', async () => {
    const { handlers, store, stop } = await boot()
    try {
      await expect(handlers.get(REQUESTS.reportMetric)(KEYED[3][3])).resolves.toEqual({ ok: true })
      expect(
        store
          .__audits()
          .filter((entry) => entry.kind === 'board.metric')
          .map((entry) => entry.detail)
      ).toEqual([{ name: 'first-frame-ms', ms: 42, surface: 'editor' }])
    } finally {
      stop()
    }
  })

  it('fleet.setGithubToken：token 真落进内存 vault（不是空过一遍闸门）', async () => {
    const { handlers, vault, stop } = await boot()
    try {
      const out = await handlers.get(REQUESTS.setGithubToken)(KEYED[4][3])
      expect(out.ok).toBe(true)
      expect(out.length).toBe(FAKE_PAT.length)
      expect(vault.get(GITHUB_TOKEN_SECRET_KEY)).toBe(FAKE_PAT)
    } finally {
      stop()
    }
  })
})

describe('F-751 §2.3-3 凭据面次序：闸必须早于 classifyGithubToken 与任何宿主写', () => {
  it('fleet.setGithubToken 传未知键时 secrets.set / storage.set 都是 0 次、audit 表零新增', async () => {
    const { handlers, orca, store, vault, stop } = await boot()
    try {
      const auditsBefore = store.__audits()
      const message = await messageOfRejection(handlers.get(REQUESTS.setGithubToken), {
        token: FAKE_PAT,
        [BOGUS]: SENTINEL
      })
      expect(message).toContain(REQUESTS.setGithubToken)
      expect(orca.secrets.set.mock.calls, '闸排到了 secrets.set 之后').toHaveLength(0)
      expect(orca.storage.set.mock.calls, '闸排到了 storage.set 之后').toHaveLength(0)
      expect(store.__audits(), '键名拼错竟被记进了形状账').toHaveLength(auditsBefore.length)
      expect(auditsBefore.some((entry) => entry.kind.startsWith('github.token.'))).toBe(false)
      expect(vault.get(GITHUB_TOKEN_SECRET_KEY), '未知键竟然换了 token').toBe(`ghp_${SENTINEL}`)
    } finally {
      stop()
    }
  })
})

describe('F-751 §2.3-4 闸加在必填键校验之前，不是替掉它', () => {
  for (const [, face, , , domain] of KEYED) {
    it(`${face}：{} 仍抛原来那句值域文案，而不是闸的「未知入参」`, async () => {
      const { handlers, stop } = await boot()
      try {
        const message = await messageOfRejection(handlers.get(face), {})
        expect(message, `${face} 空载荷没抛值域文案`).not.toBeNull()
        expect(message).not.toContain('未知入参')
        expect(message).toContain(domain)
      } finally {
        stop()
      }
    })
  }
})

describe('F-751 §2.3-5 静态锚：allowed 的每个键都被 handler 体真读到（幽灵键即红）', () => {
  // 只做「清单 ⊆ 读取」这一向：另一向（读取 ⊆ 清单）由 §2.3-2 的满键合法载荷在运行时钉，
  // 两向合起来才是集合相等。写成静态相等会让反查刀 N2 一次红两条。
  const source = readFileSync(resolve(pluginDir, 'worker/main.mjs'), 'utf8')

  for (const [faceKey, face, allowed] of KEYED) {
    it(`${face}：清单里没有 handler 不读的键`, () => {
      const read = paramsReadIn(handlerBodyOf(source, faceKey))
      for (const key of allowed) {
        expect(read, `${face} 的 allowed 键 "${key}" 从没被 handler 读到（幽灵键）`).toContain(key)
      }
    })
  }
})
