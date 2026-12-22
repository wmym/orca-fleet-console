// D43 第一步（可行性探针）：fleet.secretsProbe 只读地回报本机宿主加密存储的保护读数。
// 这条读数决定 M3「一次真实 PR 走通」卡在插件面还是宿主层，所以在写入口之前先交付它。
// 探针不碰任何凭据：断言只看读数形状与「返回体不含 vault 里的内容」。

import { describe, expect, it, vi } from 'vitest'

import activate, { createInMemoryFleetStore, readSecretsProtection } from './main.mjs'
import { GITHUB_TOKEN_SECRET_KEY, REQUESTS } from '../shared/fleet-protocol.mjs'

const MISSING_MODULE_URL = new URL('./__definitely_missing_module__.mjs', import.meta.url)

/** 假 PAT（形状合规、内容无意义）。 */
const FAKE_PAT = `${'ghp_'}${'a'.repeat(36)}`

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
    probe: fake.handlers.get(REQUESTS.secretsProbe),
    set: fake.handlers.get(REQUESTS.setGithubToken),
    status: fake.handlers.get(REQUESTS.githubTokenStatus),
    stop: () => ctx.observer.stop()
  }
}

describe('D43 fleet.secretsProbe 可行性探针', () => {
  it('宿主 host call 给出 os-keyring 时如实回报，并说明读数来自哪条 API', async () => {
    const { fake, probe, stop } = await boot({ protection: 'os-keyring' })
    try {
      const out = await probe({})
      expect(out).toMatchObject({
        ok: true,
        protection: 'os-keyring',
        protectionVia: 'host.call(secrets.protection)',
        protectionError: null,
        hostHasProtection: true,
        hostApi: { major: 1, minor: 12 }
      })
      // SecretsApi 替身没有 protection（与宿主类型文档一致：只有 get/set/delete）。
      expect(out.secretsApi).toEqual({ get: true, set: true, delete: true, protection: false })
      expect(fake.orca.host.call).toHaveBeenCalledWith('secrets.protection', undefined)
    } finally {
      stop()
    }
  })

  it('本机 unavailable 时回报 unavailable 且不抛（M3 的门在宿主层，这是可交付的结论）', async () => {
    const { probe, stop } = await boot({ protection: 'unavailable' })
    try {
      await expect(probe({})).resolves.toMatchObject({
        protection: 'unavailable',
        protectionError: null
      })
    } finally {
      stop()
    }
  })

  it('宿主没有该读数（host.has=false）→ protection=null + 可解释 error，不外抛', async () => {
    const { probe, stop } = await boot({ protection: null, hasProtection: false })
    try {
      const out = await probe({})
      expect(out.protection).toBeNull()
      expect(out.protectionError).toEqual(expect.any(String))
      expect(out.protectionError).not.toBe('')
    } finally {
      stop()
    }
  })

  it('宿主把 protection 抬进 SecretsApi 时优先用它（不用改码即自动切路）', async () => {
    const { probe, stop } = await boot({ protection: 'os-keyring', secretsProtectionApi: true })
    try {
      const out = await probe({})
      expect(out.protectionVia).toBe('secrets.protection()')
      expect(out.secretsApi.protection).toBe(true)
    } finally {
      stop()
    }
  })

  it('readSecretsProtection 只回读数：返回体里没有 vault 里的任何东西', async () => {
    const { fake, stop } = await boot()
    try {
      await fake.orca.secrets.set(GITHUB_TOKEN_SECRET_KEY, FAKE_PAT)
      const out = await readSecretsProtection(fake.orca)
      expect(JSON.stringify(out)).not.toContain(FAKE_PAT)
      expect(Object.keys(out).sort()).toEqual(['error', 'protection', 'via'])
    } finally {
      stop()
    }
  })
})

describe('D43 readSecretsProtection 直连（不经请求面也能单测）', () => {
  it('宿主对象残缺（没有 host.call、没有 secrets.protection）→ null + error，绝不抛', async () => {
    expect(await readSecretsProtection({})).toEqual({
      via: 'none',
      protection: null,
      error: expect.any(String)
    })
    expect(await readSecretsProtection(null)).toEqual({
      via: 'none',
      protection: null,
      error: expect.any(String)
    })
  })

  it('宿主返回认不出的形状（既不是字符串也不是 { status }）→ null，不猜', async () => {
    const orca = { host: { has: () => true, call: async () => ({ status: 'keychain' }) } }
    expect(await readSecretsProtection(orca)).toEqual({
      via: 'host.call(secrets.protection)',
      protection: null,
      error: expect.any(String)
    })
  })
})
