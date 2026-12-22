// D51（清除面）：fleet.clearGithubToken 的 worker 侧回归。凭据纪律同 D43（见 secrets-inject.test.mjs）——
// 这里的 token 全是假值，断言只看长度/键名/布尔，从不比较内容；「写假值→读回等长→清除」的闭环
// **只在替身上跑**，绝不往真机宿主里注入任何 PAT。
//
// 钉三条最容易出事的：
// ① 清除后状态面必须立刻回到 configured:false / state:'absent' / setAt:null（setAt 挂在 orca.storage，
//    只清 token 会留下「未配置 + 上次写入时间是三天前」的自相矛盾读数）；
// ② 幂等：宿主 SecretsApi.delete 对不存在的键是静默 no-op（返回 Promise<void>，既不抛也不回报），
//    所以重复清除不报错、只回 cleared:false，「原来有没有」由插件先读一次自己判定；
// ③ 任何路径（返回体、审计、错误消息、KV）都不出现明文。

import { describe, expect, it, vi } from 'vitest'

import activate, { createGithubTokenProvider, createInMemoryFleetStore } from './main.mjs'
import {
  GITHUB_TOKEN_SECRET_KEY,
  GITHUB_TOKEN_SET_AT_STORAGE_KEY,
  REQUESTS
} from '../shared/fleet-protocol.mjs'

const MISSING_MODULE_URL = new URL('./__definitely_missing_module__.mjs', import.meta.url)

/** 假 PAT（形状合规、内容无意义）。 */
const FAKE_PAT = `${'ghp_'}${'c'.repeat(36)}`

/**
 * fake orca：secrets 与 storage 都是**真删**的内存替身（secrets-inject 里的 storage.delete 是空桩，
 * 那样盖不住「setAt 有没有真被清掉」这条）。宿主 delete 的口径按类型文档与实现：静默 no-op、
 * 不回报是否删过东西，两种情况都不抛。
 * @param {{ hasDelete?: boolean, deleteThrows?: string|null, storageDeleteThrows?: boolean,
 *   protection?: string|null, getFailsAfter?: boolean }} [options]
 */
function fakeOrca(options = {}) {
  const handlers = new Map()
  const vault = new Map([[GITHUB_TOKEN_SECRET_KEY, FAKE_PAT]])
  const kv = new Map([[GITHUB_TOKEN_SET_AT_STORAGE_KEY, '2026-12-09T02:00:00.000Z']])
  let deletedOnce = false
  const secrets = {
    get: vi.fn(async (key) => {
      if (options.getFailsAfter && deletedOnce) {
        throw new Error('secret vault exists but could not be read')
      }
      return vault.has(key) ? vault.get(key) : null
    }),
    set: vi.fn(async (key, value) => {
      vault.set(key, value)
    })
  }
  if (options.hasDelete !== false) {
    secrets.delete = vi.fn(async (key) => {
      if (options.deleteThrows) throw new Error(`${options.deleteThrows} for ${FAKE_PAT}`)
      vault.delete(key)
      deletedOnce = true
      // 宿主真实返回：Promise<void>（对不存在的键也是这个，静默 no-op）。
      return undefined
    })
  }
  const storage = {
    get: vi.fn(async (key) => kv.get(key) ?? null),
    set: vi.fn(async (key, value) => {
      if (value === null) kv.delete(key)
      else kv.set(key, value)
    })
  }
  if (options.storageDeleteThrows) {
    storage.delete = vi.fn(async () => {
      throw new Error('storage delete rejected by host')
    })
  } else if (options.storageDelete !== false) {
    storage.delete = vi.fn(async (key) => {
      kv.delete(key)
    })
  }
  const orca = {
    api: { major: 1, minor: 12 },
    host: {
      call: vi.fn(async (method) =>
        method === 'secrets.protection'
          ? { status: options.protection ?? 'os-keyring' }
          : method === 'workspace.list'
            ? { workspaces: [], truncated: false }
            : method === 'agents.list'
              ? { agents: [] }
              : {}
      ),
      has: vi.fn(() => true)
    },
    panels: {
      handle: vi.fn((name, handler) => handlers.set(name, handler)),
      post: vi.fn()
    },
    events: { on: vi.fn() },
    storage,
    secrets
  }
  return { orca, handlers, vault, kv }
}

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
    clear: fake.handlers.get(REQUESTS.clearGithubToken),
    set: fake.handlers.get(REQUESTS.setGithubToken),
    status: fake.handlers.get(REQUESTS.githubTokenStatus),
    stop: () => ctx.observer.stop()
  }
}

describe('D51 fleet.clearGithubToken 清除面', () => {
  it('已配置时清除：返回体只有键名与布尔，vault 真空了，审计只有长度类字段', async () => {
    const { fake, store, clear, stop } = await boot()
    try {
      expect(fake.vault.get(GITHUB_TOKEN_SECRET_KEY)).toBe(FAKE_PAT)
      const out = await clear({})
      expect(out).toEqual({
        ok: true,
        key: GITHUB_TOKEN_SECRET_KEY,
        cleared: true,
        presentBefore: true,
        confirmedAbsent: true,
        hadSetAt: true,
        setAtCleared: true,
        protection: 'os-keyring'
      })
      expect(fake.vault.size).toBe(0)
      expect(fake.orca.secrets.delete).toHaveBeenCalledTimes(1)
      expect(fake.orca.secrets.delete.mock.calls[0][0]).toBe(GITHUB_TOKEN_SECRET_KEY)
      const audit = store.__audits().filter((row) => row.kind === 'github.token.cleared')
      expect(audit).toHaveLength(1)
      expect(audit[0].detail).toEqual({
        key: GITHUB_TOKEN_SECRET_KEY,
        presentBefore: true,
        cleared: true,
        confirmedAbsent: true,
        hadSetAt: true,
        setAtCleared: true,
        protection: 'os-keyring'
      })
      expect(JSON.stringify(store.__audits())).not.toContain(FAKE_PAT)
      expect(JSON.stringify(out)).not.toContain('c'.repeat(12))
      expect(store.__kvSet).not.toHaveBeenCalled()
    } finally {
      stop()
    }
  })

  it('状态面立即回到 absent：configured:false / state:"absent" / setAt:null（setAt 是最好漏的那条）', async () => {
    const { fake, clear, status, stop } = await boot()
    try {
      expect(await status({})).toMatchObject({ configured: true, state: 'present' })
      await clear({})
      const after = await status({})
      expect(after).toMatchObject({
        configured: false,
        state: 'absent',
        length: null,
        setAt: null,
        setAtSource: null
      })
      // 写入时刻真的从 orca.storage 走了，不是靠状态面把旧值藏起来。
      expect(fake.kv.has(GITHUB_TOKEN_SET_AT_STORAGE_KEY)).toBe(false)
    } finally {
      stop()
    }
  })

  it('宿主 storage 没有 delete（旧宿主）：退化成 set(key,null)，setAt 同样读不出来', async () => {
    const { fake, clear, status, stop } = await boot({ storageDelete: false })
    try {
      const out = await clear({})
      expect(out).toMatchObject({ cleared: true, setAtCleared: true })
      expect(fake.orca.storage.set).toHaveBeenCalledWith(GITHUB_TOKEN_SET_AT_STORAGE_KEY, null)
      expect((await status({})).setAt).toBeNull()
    } finally {
      stop()
    }
  })

  it('storage.delete 抛错：token 已清但如实报 setAtCleared:false（不假装全清干净）', async () => {
    const { fake, store, clear, stop } = await boot({ storageDeleteThrows: true })
    try {
      const out = await clear({})
      expect(out).toMatchObject({ ok: true, cleared: true, setAtCleared: false })
      expect(fake.vault.size).toBe(0)
      expect(
        store.__audits().find((row) => row.kind === 'github.token.cleared').detail
      ).toMatchObject({ hadSetAt: true, setAtCleared: false })
    } finally {
      stop()
    }
  })

  it('幂等（宿主 no-op 口径）：键本来不存在也不抛，重复清除只回 cleared:false', async () => {
    const { fake, store, clear, stop } = await boot()
    try {
      expect(await clear({})).toMatchObject({ cleared: true, presentBefore: true })
      const again = await clear({})
      expect(again).toMatchObject({
        ok: true,
        cleared: false,
        presentBefore: false,
        confirmedAbsent: true
      })
      expect(fake.orca.secrets.delete).toHaveBeenCalledTimes(2)
      const audits = store.__audits().filter((row) => row.kind === 'github.token.cleared')
      expect(audits.map((row) => row.detail.cleared)).toEqual([true, false])
      // 第三次仍是干净返回，不会因「键不存在」变成失败。
      expect(await clear({})).toMatchObject({ ok: true, cleared: false })
    } finally {
      stop()
    }
  })

  it('旧宿主 SecretsApi 没有 delete：响亮拒绝并记 unsupported，不动 vault', async () => {
    const { fake, store, clear, stop } = await boot({ hasDelete: false })
    try {
      await expect(clear({})).rejects.toThrow(/没有 delete/)
      expect(fake.vault.size).toBe(1)
      expect(store.__audits().map((row) => row.kind)).toContain('github.token.clear_unsupported')
      expect(JSON.stringify(store.__audits())).not.toContain(FAKE_PAT)
    } finally {
      stop()
    }
  })

  it('宿主 delete 抛错：记 clear_failed 后抛出，错误消息与审计都被脱敏', async () => {
    const { fake, store, clear, stop } = await boot({ deleteThrows: 'keyring io error' })
    try {
      const message = await clear({}).catch((cause) => cause.message)
      expect(message).toMatch(/secrets\.delete 失败/)
      expect(message).toMatch(/\[redacted\]/)
      expect(message).not.toContain(FAKE_PAT)
      expect(fake.vault.size).toBe(1) // 没删掉就是没删掉，不虚报
      const failed = store.__audits().find((row) => row.kind === 'github.token.clear_failed')
      expect(failed.detail.error).not.toContain(FAKE_PAT)
      expect(failed.detail.key).toBe(GITHUB_TOKEN_SECRET_KEY)
    } finally {
      stop()
    }
  })

  it('宿主读不回（delete 静默但回读抛错）：confirmedAbsent:null，不把未知说成已清空', async () => {
    const { clear, stop } = await boot({ getFailsAfter: true })
    try {
      expect(await clear({})).toMatchObject({
        cleared: false,
        presentBefore: true,
        confirmedAbsent: null
      })
    } finally {
      stop()
    }
  })

  it('三段闭环（只在替身上）：写假值 → 状态面读回等长 → 清除 → provider 归 null', async () => {
    const { fake, clear, set, status, stop } = await boot()
    try {
      // 起始态是「已配置真值」的替身，先清一次回到空，再走完整闭环。
      await clear({})
      expect((await status({})).configured).toBe(false)
      const written = await set({ token: FAKE_PAT })
      expect(written).toMatchObject({ length: FAKE_PAT.length, verified: true })
      const read = await status({})
      expect(read).toMatchObject({ configured: true, state: 'present', length: FAKE_PAT.length })
      expect(typeof read.setAt).toBe('string')
      expect(await createGithubTokenProvider(fake.orca)()).toBe(FAKE_PAT)
      expect(await clear({})).toMatchObject({ cleared: true, hadSetAt: true })
      expect(await createGithubTokenProvider(fake.orca)()).toBeNull()
      expect(await status({})).toMatchObject({ configured: false, state: 'absent', setAt: null })
      expect(fake.vault.size).toBe(0)
      expect(fake.kv.size).toBe(0)
    } finally {
      stop()
    }
  })
})
