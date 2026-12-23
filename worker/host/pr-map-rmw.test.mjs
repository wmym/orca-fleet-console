// §4.5（CodeRabbit 5020688288）：`upsert`/`remove` 的「读 KV → 改 → 写回」必须跨并发请求原子。
// worker 对每个请求独立起 handler，两个并发写各拿一份旧快照时，后落地的那次会把前一次整段盖掉
// （丢更新），remove 甚至能把刚写入的映射复活。这里钉四件事：
// ① 只暴露 kvGet/kvSet 的 store：跨 pr-map 实例共享的串行变更队列让 RMW 整段互斥，不丢更新；
// ② store 若提供 mutateKv（真库可用 BEGIN IMMEDIATE 实现），必须走事务通道，不许在段外补读补写；
// ③ 事务里抛的校验错（too_many_entries / kv_unavailable）不许把队列毒死——后续写照常；
// ④ 幂等路径（重复注销）在两条通道上都是一次写都不发。
import { afterEach, describe, expect, it } from 'vitest'

import { createFleetStore } from '../store/fleet-store.mjs'
import { PR_MAP_KV_KEY, PrMapValidationError, createPrMapStore } from './pr-map.mjs'

const tick = () => Promise.resolve()
const clone = (value) =>
  value === undefined || value === null ? null : JSON.parse(JSON.stringify(value))
const grab = (promise) => promise.then(() => null, (cause) => cause)
const entry = (projectId) => ({
  projectId,
  upstream: 'HKUDS/DeepTutor',
  fork: `wmym/${projectId}`,
  base: 'dev'
})

/** 只有 kvGet/kvSet 的裸 store（生产 store 现状）；`sets` 计外部通道的写。 */
function plainKv() {
  const kv = new Map()
  const fake = {
    kv,
    sets: 0,
    /** 置 true 后下一次 kvGet 抛（模拟 kv 表损坏/读失败）。 */
    throwRead: false,
    async kvGet(key) {
      await tick()
      if (fake.throwRead) {
        fake.throwRead = false
        throw new Error('no kv table')
      }
      return clone(kv.get(key))
    },
    async kvSet(key, value) {
      await tick()
      fake.sets += 1
      kv.set(key, clone(value))
    }
  }
  return fake
}

/**
 * 带事务通道的 store：`mutateKv(key, mutator)` 用串行队列模拟 SQLite 的 BEGIN IMMEDIATE——
 * 读-改-写整段互斥；mutator 返回 `{ write, result }`，`write === undefined` 表示不落写。
 * 事务进行中若有人绕开 mutateKv 直呼 kvGet/kvSet（分裂读写），当场抛。
 */
function txKv() {
  const kv = new Map()
  let chain = Promise.resolve()
  const fake = {
    kv,
    sets: 0,
    kvSetCalls: 0,
    mutateCalls: 0,
    inTx: false,
    async kvGet(key) {
      if (fake.inTx) throw new Error('事务通道内不许再绕 store 补读')
      await tick()
      return clone(kv.get(key))
    },
    async kvSet(key, value) {
      if (fake.inTx) throw new Error('事务通道内不许再绕 store 补写')
      fake.kvSetCalls += 1
      fake.sets += 1
      kv.set(key, clone(value))
    },
    async mutateKv(key, mutator) {
      fake.mutateCalls += 1
      const task = async () => {
        await tick() // 段间串行、到达顺序不定——真库的锁语义同款
        fake.inTx = true
        try {
          const out = mutator(clone(kv.get(key)))
          if (out && out.write !== undefined) {
            kv.set(key, clone(out.write))
            fake.sets += 1
          }
          return out ? out.result : undefined
        } finally {
          fake.inTx = false
        }
      }
      const run = chain.then(task, task)
      chain = run.then(
        () => undefined,
        () => undefined
      )
      return run
    }
  }
  return fake
}

describe('§4.5 upsert/remove 并发 RMW 不丢更新（裸 kv 的共享串行队列）', () => {
  it('两个 pr-map 实例共享一个 store 并发 upsert：两条映射都活下来', async () => {
    const store = plainKv()
    const a = createPrMapStore({ store })
    const b = createPrMapStore({ store })
    await Promise.all([a.upsert(entry('p-a')), b.upsert(entry('p-b'))])
    expect(Object.keys(store.kv.get(PR_MAP_KV_KEY)).sort()).toEqual(['p-a', 'p-b'])
    expect((await a.list()).runtimeCount).toBe(2)
  })

  it('并发 upsert + remove（不同键）：删掉的绝不被旧快照复活，写进的绝不丢', async () => {
    const store = plainKv()
    const map = createPrMapStore({ store })
    await map.upsert(entry('p-a'))
    await map.upsert(entry('p-b'))
    await Promise.all([map.upsert(entry('p-c')), map.remove({ projectId: 'p-a' })])
    // 两条更新段串行后顺序任意，但终态唯一：{p-b, p-c}——既不是丢写的 {p-a,p-b}∪…，
    // 也不是 remove 拿旧快照把 p-a 带回来的复活态。
    expect(Object.keys(store.kv.get(PR_MAP_KV_KEY)).sort()).toEqual(['p-b', 'p-c'])
    expect(await map.resolve(['p-a'])).toMatchObject({ entry: null })
  })

  it('并发 注销默认键 + 新键写入：tombstone 与新条目都落盘，计数不坏', async () => {
    const store = plainKv()
    const map = createPrMapStore({ store })
    const [removed, up] = await Promise.all([
      map.remove({ projectId: 'deeptutor' }),
      map.upsert(entry('p-x'))
    ])
    expect(removed.tombstoned).toBe(true)
    expect(up.source).toBe('runtime')
    const raw = store.kv.get(PR_MAP_KV_KEY)
    expect(raw.deeptutor).toEqual({ source: 'tombstone' })
    expect(Object.keys(raw)).toContain('p-x')
    const view = await map.list()
    expect(view).toMatchObject({ tombstoneCount: 1, runtimeCount: 1 })
    expect(await map.resolve(['deeptutor'])).toMatchObject({ entry: null, source: null })
  })

  it('异常后队列不中毒：配额拒绝与读坏都不许卡死后续写', async () => {
    const store = plainKv()
    const map = createPrMapStore({ store, maxEntries: 1 })
    const results = await Promise.allSettled([map.upsert(entry('p-a')), map.upsert(entry('p-b'))])
    // 配额 1：两段串行后必有一段被 too_many_entries 拒掉，另一段成——终态恰好一条。
    const ok = results.filter((r) => r.status === 'fulfilled')
    const failed = results.filter(
      (r) =>
        r.status === 'rejected' &&
        r.reason instanceof PrMapValidationError &&
        r.reason.reason === 'too_many_entries'
    )
    expect(ok).toHaveLength(1)
    expect(failed).toHaveLength(1)
    expect(Object.keys(store.kv.get(PR_MAP_KV_KEY))).toHaveLength(1)
    // 读坏一段（kv_unavailable）之后，队列必须照常运转。
    store.throwRead = true
    await expect(map.upsert(entry('p-e'))).rejects.toThrow(/kv_unavailable/)
    await map.remove({ projectId: 'p-a' })
    await map.remove({ projectId: 'p-b' })
    const after = await map.upsert(entry('p-z'))
    expect(after.source).toBe('runtime')
    expect(await map.resolve(['p-z'])).toMatchObject({ source: 'runtime' })
  })

  it('幂等注销零写：重复 remove 在裸 kv 通道上不发第二次 kvSet', async () => {
    const store = plainKv()
    const map = createPrMapStore({ store })
    await map.remove({ projectId: 'deeptutor' })
    const sets = store.sets
    expect((await map.remove({ projectId: 'deeptutor' })).changed).toBe(false)
    expect(store.sets).toBe(sets)
  })
})

describe('§4.5 store 提供 mutateKv 时优先走事务通道', () => {
  it('并发 upsert 全走事务段：外部 kvSet 一次都不碰，两条映射都在', async () => {
    const store = txKv()
    const a = createPrMapStore({ store })
    const b = createPrMapStore({ store })
    await Promise.all([a.upsert(entry('p-a')), b.upsert(entry('p-b'))])
    expect(store.mutateCalls).toBe(2)
    expect(store.kvSetCalls).toBe(0)
    expect(Object.keys(store.kv.get(PR_MAP_KV_KEY)).sort()).toEqual(['p-a', 'p-b'])
    const [removed, up] = await Promise.all([
      a.remove({ projectId: 'p-a' }),
      b.upsert(entry('p-c'))
    ])
    expect(removed.changed).toBe(true)
    expect(up.entryCount).toBe(2)
    expect(Object.keys(store.kv.get(PR_MAP_KV_KEY)).sort()).toEqual(['p-b', 'p-c'])
    expect(store.kvSetCalls).toBe(0)
  })

  it('事务通道上的等价复原（D68）：命中默认三段 → 从 KV 整键去掉，仍走事务', async () => {
    const store = txKv()
    const map = createPrMapStore({ store })
    await map.remove({ projectId: 'deeptutor' })
    const back = await map.upsert({
      projectId: 'deeptutor',
      upstream: 'HKUDS/DeepTutor',
      fork: 'wmym/DeepTutor',
      base: 'dev'
    })
    expect(back.source).toBe('default')
    expect(store.kvSetCalls).toBe(0)
    expect((await map.resolve(['deeptutor'])).source).toBe('default')
    expect((await map.list()).tombstoneCount).toBe(0)
  })

  it('事务段内校验失败与 store 读坏：报错形状与裸通道一致，且队列不中毒', async () => {
    const store = txKv()
    const map = createPrMapStore({ store, maxEntries: 1 })
    await Promise.allSettled([map.upsert(entry('p-a')), map.upsert(entry('p-b'))])
    const late = await map.upsert(entry('p-c')).then(
      () => 'ok',
      (cause) => cause
    )
    expect(late).toBeInstanceOf(PrMapValidationError)
    expect(late.reason).toBe('too_many_entries')
    // mutateKv 本身被拒（等价于 store 事务起不来）→ kv_unavailable，后续操作照常。
    store.mutateKv = async () => {
      throw new Error('database is locked')
    }
    const broken = await grab(map.remove({ projectId: 'p-a' }))
    expect(broken).toBeInstanceOf(PrMapValidationError)
    expect(broken.reason).toBe('kv_unavailable')
  })

  it('幂等注销零写：mutateKv 事务里也不许落第二次写', async () => {
    const store = txKv()
    const map = createPrMapStore({ store })
    await map.remove({ projectId: 'deeptutor' })
    const sets = store.sets
    expect((await map.remove({ projectId: 'deeptutor' })).changed).toBe(false)
    expect(store.sets).toBe(sets)
  })
})

describe('§4.5 真 SQLite 库（尚无 mutateKv：共享 store 的串行队列必须兜住）', () => {
  /** @type {Array<{ close: () => Promise<void> }>} */
  const opened = []
  afterEach(async () => {
    for (const store of opened.splice(0)) await store.close()
  })

  it('同一 store 两个 pr-map 实例四路并发：三条映射 + 一个 tombstone 一个不丢', async () => {
    const store = await createFleetStore(':memory:')
    opened.push(store)
    const a = createPrMapStore({ store })
    const b = createPrMapStore({ store })
    await Promise.all([
      a.upsert(entry('p-a')),
      b.upsert(entry('p-b')),
      b.upsert(entry('p-c')),
      a.remove({ projectId: 'deeptutor' })
    ])
    const view = await a.list()
    expect(view).toMatchObject({ runtimeCount: 3, tombstoneCount: 1 })
    expect(view.entries.map((e) => e.projectId)).toEqual(['p-a', 'p-b', 'p-c'])
    expect(await b.resolve(['deeptutor'])).toMatchObject({ entry: null })
  })
})
