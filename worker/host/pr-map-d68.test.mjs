// D68 worker/host/pr-map.mjs 单测：注销之后要回得到「纯默认项」。
//
// 缺陷不是越权通道（值没变、resolve() 的结果不变），而是**层级不可逆**：
// A 步 source:default → B 步 tombstone → E/F 步按原值写回变成 source:runtime + overridden:true。
// 一次试探性注销永久改写了「这条映射到底谁提供的」，overridden 从此不再是「有人特意覆盖过」的证据。
//
// 判据是单向的：**内容等价的覆盖 = 没有覆盖意图**。所以等价只让**写入口**把键从 KV 里去掉；
// 注销面即便遇到等价条目也必须照旧留 tombstone——否则「先写成等价再注销」就能让遮蔽永不落地，
// 把 D59 立起来的封锁面绕掉。这里的反向哨兵（真覆盖、防绕过、幂等、配额）故意在修复前后都该绿，
// 它们钉的是「不要过度修」这条边界。

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { createFleetStore } from '../store/fleet-store.mjs'
import { PR_MAP_KV_KEY, PR_PROJECT_MAP, createPrMapStore } from './pr-map.mjs'

/** 最小 KV 替身。`sets` 用来证明幂等路径一次写都不发。 */
function kvStore() {
  const kv = new Map()
  const fake = {
    kv,
    sets: 0,
    async kvGet(key) {
      return kv.has(key) ? JSON.parse(JSON.stringify(kv.get(key))) : null
    },
    async kvSet(key, value) {
      fake.sets += 1
      kv.set(key, value)
    }
  }
  return fake
}

/** 默认项的三段原值（与 PR_PROJECT_MAP.deeptutor 一致）。 */
const AS_DEFAULT = { upstream: 'HKUDS/DeepTutor', fork: 'wmym/DeepTutor', base: 'dev' }

describe('D68 等价复原回到 default（判据：内容等价的覆盖 = 没有覆盖意图）', () => {
  it('取证序列 A→B→E→F：注销默认项后按原值写回，F 回到 source=default / overridden=false', async () => {
    const store = kvStore()
    const map = createPrMapStore({ store })
    // A 注销前：纯默认项。
    expect((await map.list()).entries).toEqual([
      { ...AS_DEFAULT, projectId: 'deeptutor', source: 'default', overridden: false }
    ])
    expect(await map.list()).toMatchObject({ runtimeCount: 0, tombstoneCount: 0, defaultCount: 1 })
    // B 注销：落 tombstone（这一段是 T-116 验收过的，不能改）。
    expect(await map.remove({ projectId: 'deeptutor' })).toEqual({
      projectId: 'deeptutor',
      tombstoned: true,
      changed: true,
      entryCount: 0,
      tombstoneCount: 1
    })
    // E 复原：写回与默认项逐字等价的三段 → 这条不是覆盖，键要从 KV 里整个去掉。
    const saved = await map.upsert({ projectId: 'deeptutor', ...AS_DEFAULT })
    expect(saved).toMatchObject({ entryCount: 0, source: 'default' })
    expect(saved.entry).toEqual({ projectId: 'deeptutor', ...AS_DEFAULT, source: 'default' })
    expect(store.kv.get(PR_MAP_KV_KEY)).toEqual({}) // KV 里压根没有这个键 = 回到 default 层
    // F 复原后：与 A 逐字相同（overridden 不再被一次试探性注销永久点亮）。
    const view = await map.list()
    expect(view.entries).toEqual([
      { ...AS_DEFAULT, projectId: 'deeptutor', source: 'default', overridden: false }
    ])
    expect(view).toMatchObject({ runtimeCount: 0, tombstoneCount: 0, defaultCount: 1 })
    // 复原不是「重新接通越权面」：resolve 给的是默认层的同一个值，与 A 一致。
    expect(await map.resolve(['deeptutor'])).toMatchObject({ source: 'default', entry: AS_DEFAULT })
  })

  it('真覆盖（任一段不同）注销后写回：仍是 runtime + overridden，不等价就不许抹掉覆盖层', async () => {
    const patches = [
      { base: 'main' },
      { fork: 'someone-else/DeepTutor' },
      { upstream: 'other/DeepTutor' }
    ]
    for (const patch of patches) {
      const store = kvStore()
      const map = createPrMapStore({ store })
      await map.remove({ projectId: 'deeptutor' })
      const saved = await map.upsert({ projectId: 'deeptutor', ...AS_DEFAULT, ...patch })
      expect(saved).toMatchObject({ source: 'runtime', entryCount: 1 })
      expect(store.kv.get(PR_MAP_KV_KEY)).toEqual({ deeptutor: { ...AS_DEFAULT, ...patch } })
      expect((await map.list()).entries[0]).toMatchObject({ source: 'runtime', overridden: true })
    }
  })

  it('等价判据按键不比值：别的键用默认项那三段照样是真覆盖（没有可退回的层）', async () => {
    const store = kvStore()
    const map = createPrMapStore({ store })
    const saved = await map.upsert({ projectId: 'p1', ...AS_DEFAULT })
    expect(saved).toMatchObject({ source: 'runtime', entryCount: 1 })
    expect(Object.keys(store.kv.get(PR_MAP_KV_KEY))).toEqual(['p1'])
    const p1 = (await map.list()).entries.find((entry) => entry.projectId === 'p1')
    // 非默认键没有「被顶掉」的默认项，overridden 恒 false（既有口径）。
    expect(p1).toMatchObject({ source: 'runtime', overridden: false })
    // 注销它 = 物理删（没有第二层要遮蔽），默认项不受牵连。
    expect(await map.remove({ projectId: 'p1' })).toMatchObject({
      tombstoned: false,
      changed: true
    })
    expect((await map.resolve(['p1'])).entry).toBeNull()
    expect((await map.resolve(['deeptutor'])).source).toBe('default')
  })

  it('归一后等价也算等价：大小写/首尾空白不影响退回 default（与写入口同一条归一）', async () => {
    const store = kvStore()
    const map = createPrMapStore({ store })
    await map.remove({ projectId: 'deeptutor' })
    const saved = await map.upsert({
      projectId: '  DeepTutor  ',
      upstream: ' HKUDS/DeepTutor ',
      fork: 'wmym/DeepTutor',
      base: 'dev'
    })
    expect(saved).toMatchObject({ source: 'default', entryCount: 0 })
    expect(store.kv.get(PR_MAP_KV_KEY)).toEqual({})
    expect((await map.list()).entries[0]).toMatchObject({ source: 'default', overridden: false })
  })

  it('防绕过：先写等价条目（键已退回 KV 之外）再注销，tombstone 照旧落地，resolve 仍是无映射', async () => {
    const store = kvStore()
    const map = createPrMapStore({ store })
    await map.upsert({ projectId: 'deeptutor', ...AS_DEFAULT }) // 等价写 → 键不在 KV 里
    expect(store.kv.get(PR_MAP_KV_KEY)).toEqual({})
    const out = await map.remove({ projectId: 'deeptutor' })
    expect(out).toMatchObject({ tombstoned: true, changed: true, tombstoneCount: 1 })
    expect(store.kv.get(PR_MAP_KV_KEY)).toEqual({ deeptutor: { source: 'tombstone' } })
    expect(await map.resolve(['deeptutor'])).toEqual({ entry: null, source: null, kvError: false })
    expect((await map.list()).entries).toEqual([])
  })

  it('库里已有等价运行期条目（缺陷遗留态）：注销按 tombstone 处理，不做等价短路', async () => {
    const store = kvStore()
    store.kv.set(PR_MAP_KV_KEY, { deeptutor: { ...AS_DEFAULT } })
    const map = createPrMapStore({ store })
    expect((await map.list()).entries[0]).toMatchObject({ source: 'runtime', overridden: true })
    expect(await map.remove({ projectId: 'deeptutor' })).toMatchObject({
      tombstoned: true,
      changed: true
    })
    expect(store.kv.get(PR_MAP_KV_KEY)).toEqual({ deeptutor: { source: 'tombstone' } })
  })

  it('重复注销仍然 changed=false，且一次写都不发（T-116 验收的幂等不能被 D68 带歪）', async () => {
    const store = kvStore()
    const map = createPrMapStore({ store })
    const first = await map.remove({ projectId: 'deeptutor' })
    const setsAfterFirst = store.sets
    expect(await map.remove({ projectId: 'deeptutor' })).toEqual({
      projectId: 'deeptutor',
      tombstoned: true,
      changed: false,
      entryCount: 0,
      tombstoneCount: 1
    })
    expect(store.sets).toBe(setsAfterFirst)
    // 等价复原 → 再注销 → 再注销：每一轮都回到同一个终态。
    await map.upsert({ projectId: 'deeptutor', ...AS_DEFAULT })
    expect(await map.remove({ projectId: 'deeptutor' })).toMatchObject({ changed: true })
    expect(await map.remove({ projectId: 'deeptutor' })).toMatchObject({
      changed: false,
      tombstoneCount: 1
    })
    expect(first).toMatchObject({ changed: true })
  })

  it('配额不回归：标记不占名额，等价条目也不算覆盖，写满后等价写回不再堵第二遍', async () => {
    const store = kvStore()
    const map = createPrMapStore({ store, maxEntries: 3 })
    for (const projectId of ['p1', 'p2', 'p3']) {
      await map.upsert({ projectId, upstream: 'a/b', fork: 'c/d', base: 'dev' })
    }
    await expect(
      map.upsert({ projectId: 'p4', upstream: 'a/b', fork: 'c/d', base: 'dev' })
    ).rejects.toThrow(/too_many_entries/)
    // 注销源码默认键多出一个标记，生效条目仍是 3（标记不占名额）。
    expect((await map.remove({ projectId: 'deeptutor' })).entryCount).toBe(3)
    // 等价复原把标记抹掉且不留覆盖 → 一格名额都不占。
    expect((await map.upsert({ projectId: 'deeptutor', ...AS_DEFAULT })).entryCount).toBe(3)
    expect((await map.list()).tombstoneCount).toBe(0)
    expect(Object.keys(store.kv.get(PR_MAP_KV_KEY))).toEqual(['p1', 'p2', 'p3'])
    // 名额仍然可回收：注销一条运行期条目后立刻写得进第 4 条。
    expect((await map.remove({ projectId: 'p2' })).entryCount).toBe(2)
    const fourth = await map.upsert({ projectId: 'p4', upstream: 'a/b', fork: 'c/d', base: 'dev' })
    expect(fourth.entryCount).toBe(3)
  })

  it('自定义 defaults 同样适用（判据吃的是 base，不是 PR_PROJECT_MAP 字面量）', async () => {
    const store = kvStore()
    const map = createPrMapStore({
      store,
      defaults: { proj: { upstream: 'a/b', fork: 'c/d', base: 'dev' } },
      kvKey: 'custom_pr_map'
    })
    await map.remove({ projectId: 'proj' })
    const saved = await map.upsert({ projectId: 'proj', upstream: 'a/b', fork: 'c/d', base: 'dev' })
    expect(saved.source).toBe('default')
    expect(store.kv.get('custom_pr_map')).toEqual({})
  })
})

/**
 * 真库那一条不是形式：D68 的落点就是「键有没有躺在 KV 里」，而 KV 通道是 store 的契约外扩展——
 * 双桩里删掉了键，不代表真库重开后不又把那条等价覆盖读回来。
 */
describe('D68 真库持久化（等价复原要经得起重启）', () => {
  /** @type {string[]} */
  const dirs = []
  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('注销 → 原值写回 → 重开同一个库：仍是 default 层，不会一重启又坐实成 runtime', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fleet-prmap-d68-'))
    dirs.push(dir)
    const dbPath = join(dir, 'fleet.db')
    const store = await createFleetStore(dbPath)
    const map = createPrMapStore({ store })
    await map.remove({ projectId: 'deeptutor' })
    const saved = await map.upsert({ projectId: 'deeptutor', ...AS_DEFAULT })
    expect(saved.source).toBe('default')
    await store.close()

    const reopened = await createFleetStore(dbPath)
    const again = createPrMapStore({ store: reopened })
    expect(await again.list()).toMatchObject({
      runtimeCount: 0,
      tombstoneCount: 0,
      defaultCount: 1
    })
    expect((await again.list()).entries).toEqual([
      {
        ...PR_PROJECT_MAP.deeptutor,
        projectId: 'deeptutor',
        source: 'default',
        overridden: false
      }
    ])
    expect((await again.resolve(['deeptutor'])).source).toBe('default')
    await reopened.close()
  })
})
