// D43 第二步（写入口 + 状态面）：fleet.setGithubToken / fleet.githubTokenStatus 的 worker 侧回归。
// 探针见 worker/secrets-probe.test.mjs。核心不是功能而是**凭据纪律**：token 只能经 orca.secrets.set 进宿主加密存储，
// 不得进 SQLite（含 kv 表）、不得进 KV、不得进审计/返回体/错误消息原文。
//
// 测试里的 token 全是假值；断言只看**长度/键名**与「JSON 里不含该子串」，从不比较内容本身。

import { describe, expect, it, vi } from 'vitest'

import activate, { createGithubTokenProvider, createInMemoryFleetStore } from './main.mjs'
import {
  GITHUB_TOKEN_SECRET_KEY,
  GITHUB_TOKEN_SET_AT_STORAGE_KEY,
  REQUESTS
} from '../shared/fleet-protocol.mjs'
import { GITHUB_TOKEN_MAX_LENGTH, classifyGithubToken } from './github/token-shape.mjs'

const MISSING_MODULE_URL = new URL('./__definitely_missing_module__.mjs', import.meta.url)

/** 假 PAT（形状合规、内容无意义）。 */
const FAKE_PAT = `${'ghp_'}${'a'.repeat(36)}`
const FAKE_FINE_GRAINED = `${'github_pat_'}${'b'.repeat(60)}`

/**
 * fake orca：secrets 是真内存保险库（宿主行为的形状替身），host.has/call 可配。
 * @param {{ protection?: string|null, hasProtection?: boolean, setFails?: string|null,
 *   secretsProtectionApi?: boolean }} [options]
 */
function fakeOrca(options = {}) {
  const handlers = new Map()
  const vault = new Map()
  const kv = new Map()
  const protection = options.protection === undefined ? 'os-keyring' : options.protection
  const orca = {
    api: { major: 1, minor: 12 },
    host: {
      call: vi.fn(async (method) => {
        if (method === 'workspace.list') {
          return { workspaces: [], truncated: false }
        }
        if (method === 'agents.list') {
          return { agents: [] }
        }
        if (method === 'secrets.protection') {
          if (typeof protection !== 'string') {
            throw new Error('no such method')
          }
          return { status: protection }
        }
        return {}
      }),
      has: vi.fn((method) =>
        method === 'secrets.protection' ? options.hasProtection !== false : true
      )
    },
    panels: {
      handle: vi.fn((name, handler) => handlers.set(name, handler)),
      post: vi.fn()
    },
    events: { on: vi.fn() },
    storage: {
      get: vi.fn(async (key) => kv.get(key) ?? null),
      set: vi.fn(async (key, value) => {
        kv.set(key, value)
      }),
      delete: vi.fn(),
      keys: vi.fn(async () => [...kv.keys()]),
      onDidChange: vi.fn()
    },
    secrets: {
      get: vi.fn(async (key) => (vault.has(key) ? vault.get(key) : null)),
      set: vi.fn(async (key, value) => {
        if (options.setFails) {
          throw new Error(options.setFails)
        }
        vault.set(key, value)
      }),
      delete: vi.fn(async (key) => vault.delete(key))
    }
  }
  if (options.secretsProtectionApi) {
    orca.secrets.protection = vi.fn(async () => ({ status: protection ?? 'unavailable' }))
  }
  return { orca, handlers, vault, kv }
}

/** 带 kv 探针的 store：任何把 token 往 SQLite kv 表里塞的做法都会被这只眼睛抓到。 */
function spyStore() {
  const store = createInMemoryFleetStore()
  const kvSet = vi.fn()
  const kvGet = vi.fn(async () => null)
  return Object.assign(store, { kvSet, kvGet, __kvSet: kvSet })
}

async function boot(options = {}) {
  const fake = fakeOrca(options)
  const store = spyStore()
  const ctx = await activate(fake.orca, {
    store,
    schedulerModuleUrl: MISSING_MODULE_URL,
    pollIntervalMs: 3_600_000
  })
  return {
    fake,
    store,
    ctx,
    set: fake.handlers.get(REQUESTS.setGithubToken),
    status: fake.handlers.get(REQUESTS.githubTokenStatus),
    stop: () => ctx.observer.stop()
  }
}

describe('D43 fleet.setGithubToken 写入口', () => {
  it('形状校验：空/纯空白/超长/含内部空白/不像 PAT/非字符串一律拒绝，且不动宿主', async () => {
    const { fake, set, store, stop } = await boot()
    try {
      const bad = [
        ['missing', undefined],
        ['empty', ''],
        ['empty', '   \t\n '],
        ['too-long', `${'ghp_'}${'a'.repeat(GITHUB_TOKEN_MAX_LENGTH)}`],
        ['has-whitespace', `ghp_${'a'.repeat(18)} ${'b'.repeat(18)}`],
        ['not-a-pat-shape', 'password123'],
        ['not-a-pat-shape', 'hunter2'],
        ['missing', 42],
        ['missing', { token: FAKE_PAT }]
      ]
      for (const [reason, token] of bad) {
        await expect(set({ token })).rejects.toThrow(new RegExp(`形状不合格（${reason}）`))
        expect(fake.orca.secrets.set).not.toHaveBeenCalled()
      }
      expect(fake.orca.secrets.set).not.toHaveBeenCalled()
      expect(fake.vault.size).toBe(0)
      const rejected = store.__audits().filter((row) => row.kind === 'github.token.rejected')
      expect(rejected.length).toBe(bad.length)
      expect(rejected.map((row) => row.detail.reason)).toEqual(bad.map(([reason]) => reason))
    } finally {
      stop()
    }
  })

  it('拒绝消息不回显输入的任何片段（含首尾空白变体与子串）', async () => {
    const { set, stop } = await boot()
    try {
      for (const token of ['password123', 'ghp_short', ` ghp_${'z'.repeat(36)} extra`]) {
        let message = ''
        try {
          await set({ token })
        } catch (cause) {
          message = cause.message
        }
        expect(message).not.toBe('')
        for (const fragment of [token, token.slice(0, 8), token.slice(-8), 'z'.repeat(12)]) {
          expect(message).not.toContain(fragment)
        }
      }
    } finally {
      stop()
    }
  })

  it('写入：只走 orca.secrets.set + 共用键名常量，返回体只有长度类字段', async () => {
    const { fake, set, stop } = await boot()
    try {
      const out = await set({ token: `  ${FAKE_PAT}  ` })
      expect(fake.orca.secrets.set).toHaveBeenCalledTimes(1)
      expect(fake.orca.secrets.set.mock.calls[0][0]).toBe(GITHUB_TOKEN_SECRET_KEY)
      expect(out).toEqual({
        ok: true,
        key: GITHUB_TOKEN_SECRET_KEY,
        protection: 'os-keyring',
        length: FAKE_PAT.length,
        verified: true,
        readBackLength: FAKE_PAT.length
      })
      expect(JSON.stringify(out)).not.toContain(FAKE_PAT)
    } finally {
      stop()
    }
  })

  it('fine-grained PAT 也认（形状白名单不只 classic）', async () => {
    const { fake, set, stop } = await boot()
    try {
      const out = await set({ token: FAKE_FINE_GRAINED })
      expect(out.length).toBe(FAKE_FINE_GRAINED.length)
      expect(fake.vault.get(GITHUB_TOKEN_SECRET_KEY).length).toBe(FAKE_FINE_GRAINED.length)
    } finally {
      stop()
    }
  })

  it('protection=unavailable + 宿主 set 抛错：降级成可解释失败，无未捕获抛出，且不漏明文', async () => {
    const { fake, set, store, stop } = await boot({
      protection: 'unavailable',
      setFails: 'OS keyring is unavailable; secret not stored'
    })
    try {
      const message = await set({ token: FAKE_PAT }).then(
        () => {
          throw new Error('应当拒绝，而不是写成功')
        },
        (error) => error.message
      )
      expect(message).toMatch(/secrets\.set 失败/)
      expect(message).toMatch(/protection=unavailable/)
      expect(message).not.toContain(FAKE_PAT)
      expect(fake.vault.size).toBe(0)
      const failed = store.__audits().filter((row) => row.kind === 'github.token.write_failed')
      expect(failed).toHaveLength(1)
      expect(failed[0].detail.protection).toBe('unavailable')
      expect(JSON.stringify(store.__audits())).not.toContain(FAKE_PAT)
      // 抛错之后请求面仍可用（worker 没被这次失败打死）。
      await expect(set({ token: 'nope' })).rejects.toThrow(/形状不合格/)
    } finally {
      stop()
    }
  })

  it('凭据纪律：token 不进 KV、不进任何审计 detail、不进 orca.storage', async () => {
    const { fake, set, store, stop } = await boot()
    try {
      await set({ token: FAKE_PAT })
      expect(store.__kvSet).not.toHaveBeenCalled()
      expect(JSON.stringify(store.__audits())).not.toContain(FAKE_PAT)
      const storageWrites = fake.orca.storage.set.mock.calls.map(([key, value]) => [key, value])
      expect(storageWrites.map(([key]) => key)).toEqual([GITHUB_TOKEN_SET_AT_STORAGE_KEY])
      expect(JSON.stringify(storageWrites)).not.toContain(FAKE_PAT)
    } finally {
      stop()
    }
  })

  it('写入时刻落 orca.storage（不含 token），供状态面回报', async () => {
    const { fake, set, status, stop } = await boot()
    try {
      await set({ token: FAKE_PAT })
      const setAt = fake.kv.get(GITHUB_TOKEN_SET_AT_STORAGE_KEY)
      expect(Date.parse(setAt)).not.toBeNaN()
      const out = await status({})
      expect(out.setAt).toBe(setAt)
      expect(out.setAtSource).toBe('orca.storage')
      expect(JSON.stringify(out)).not.toContain(FAKE_PAT)
    } finally {
      stop()
    }
  })
})

describe('D43 fleet.githubTokenStatus 只读状态面', () => {
  it('未配置 → configured=false / state=absent / length=null', async () => {
    const { status, stop } = await boot()
    try {
      expect(await status({})).toMatchObject({
        ok: true,
        key: GITHUB_TOKEN_SECRET_KEY,
        configured: false,
        state: 'absent',
        length: null,
        protection: 'os-keyring'
      })
    } finally {
      stop()
    }
  })

  it('已配置 → configured=true + 等长读数，返回体不含明文', async () => {
    const { fake, status, stop } = await boot()
    try {
      await fake.orca.secrets.set(GITHUB_TOKEN_SECRET_KEY, FAKE_PAT)
      const out = await status({})
      expect(out).toMatchObject({ configured: true, state: 'present', length: FAKE_PAT.length })
      expect(JSON.stringify(out)).not.toContain(FAKE_PAT)
      expect(JSON.stringify(out)).not.toContain('b'.repeat(10))
    } finally {
      stop()
    }
  })

  it('宿主拒绝读（保险库坏 / 加密不可用）→ state=unreadable，不谎报未配置', async () => {
    const { fake, status, stop } = await boot()
    try {
      fake.orca.secrets.get = vi.fn(async () => {
        throw new Error('secret vault exists but could not be read')
      })
      const out = await status({})
      expect(out).toMatchObject({ configured: false, state: 'unreadable', length: null })
    } finally {
      stop()
    }
  })
})

describe('D43 键名一致性（写入口与读侧必须是同一个键）', () => {
  it('常量就是简报里的 github_token', () => {
    expect(GITHUB_TOKEN_SECRET_KEY).toBe('github_token')
  })

  it('写入口写的键 === 状态面读的键 === githubTokenProvider 读的键', async () => {
    const { fake, set, status, stop } = await boot()
    try {
      await set({ token: FAKE_PAT })
      await status({})
      const provider = createGithubTokenProvider(fake.orca)
      expect(await provider()).toBe(FAKE_PAT)
      const writtenKey = fake.orca.secrets.set.mock.calls[0][0]
      const readKeys = [...new Set(fake.orca.secrets.get.mock.calls.map(([key]) => key))]
      expect(readKeys).toEqual([writtenKey])
      expect(readKeys).toEqual([GITHUB_TOKEN_SECRET_KEY])
    } finally {
      stop()
    }
  })

  it('provider：宿主缺失/读抛/空串都归一成 null（PR 通道按缺 token 跳过，不让 approve 失败）', async () => {
    expect(await createGithubTokenProvider({})()).toBeNull()
    expect(await createGithubTokenProvider({ secrets: { get: async () => null } })()).toBeNull()
    expect(
      await createGithubTokenProvider({
        secrets: {
          get: async () => {
            throw new Error('no vault')
          }
        }
      })()
    ).toBeNull()
    expect(await createGithubTokenProvider({ secrets: { get: async () => '' } })()).toBeNull()
  })
})

describe('D43 classifyGithubToken 纯函数边界', () => {
  it('40 位十六进制的旧 token 认，边界长度两侧都查', () => {
    expect(classifyGithubToken(`g${'a'.repeat(39)}`).ok).toBe(false)
    expect(classifyGithubToken('0123456789abcdef0123456789abcdef01234567')).toEqual({
      ok: true,
      token: '0123456789abcdef0123456789abcdef01234567',
      length: 40
    })
    expect(classifyGithubToken(`${'ghp_'}${'a'.repeat(20)}`).ok).toBe(true)
    expect(classifyGithubToken(`${'ghp_'}${'a'.repeat(19)}`).reason).toBe('not-a-pat-shape')
    expect(classifyGithubToken(`${'ghp_'}${'a'.repeat(240)}`).ok).toBe(true)
    expect(classifyGithubToken(`${'ghp_'}${'a'.repeat(251)}`).ok).toBe(true)
    expect(classifyGithubToken(`${'ghp_'}${'a'.repeat(252)}`).reason).toBe('too-long')
  })

  it('reason 是闭集，绝不带输入内容', () => {
    const allowed = new Set(['missing', 'empty', 'too-long', 'has-whitespace', 'not-a-pat-shape'])
    const secrets = ['a'.repeat(300), `${'gh p_'}${'a'.repeat(36)}`, 'hunter2']
    for (const value of [...secrets, undefined, null, 1]) {
      const verdict = classifyGithubToken(value)
      if (verdict.ok) {
        expect.unreachable('这些输入都不该通过形状校验')
      }
      expect(allowed.has(verdict.reason)).toBe(true)
      for (const secret of secrets) {
        expect(JSON.stringify(verdict)).not.toContain(secret.slice(0, 24))
      }
    }
  })
})
