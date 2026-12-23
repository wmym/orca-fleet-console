// §4.4 单测（自 pr-map.test.mjs 拆出，动机是体积闸额度；断言本身一字未改）。
// 映射查找必须只认**自有键**：`base[key]` / `map[key]` 直查普通对象时，`resolve('constructor')`
// 会命中 Object 构造器本身，拼出一条只有 projectId、upstream/fork/base 全缺的**不完整条目**——
// approve 拿到它不会走 pr.skipped，而是带着 undefined 进 git argv / API URL 段。
// 修法是全链路无原型字典 + 查找点 hasOwn；反面同样要钉死：形状合法的 `constructor` 键是
// **真映射**，不许被修法误杀（写/列/解/删照常）。
import { describe, expect, it } from 'vitest'

import { PR_MAP_KV_KEY, createPrMapStore } from './pr-map.mjs'

/** 最小 KV 替身（与 pr-map.test.mjs 同款，够本文件用）。 */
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
      kv.set(key, JSON.parse(JSON.stringify(value)))
    }
  }
  return fake
}

describe('§4.4 原型链键不得误命中映射查找', () => {
  /** 原型上真实存在、但 KV 里压根没配过的名字：全部按「无映射」收。 */
  const PROTO_KEYS = ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty']

  it('空映射：resolve 对原型链名字一律不命中，绝不回一条缺 upstream/fork/base 的不完整条目', async () => {
    const map = createPrMapStore({ store: kvStore() })
    for (const key of PROTO_KEYS) {
      expect(await map.resolve([key])).toEqual({ entry: null, source: null, kvError: false })
    }
  })

  it('空映射：list 只透出真实默认项，原型键既不计数也不进视图', async () => {
    const view = await createPrMapStore({ store: kvStore() }).list()
    expect(view.entries.map((entry) => [entry.projectId, entry.source])).toEqual([
      ['deeptutor', 'default']
    ])
    expect(view).toMatchObject({ runtimeCount: 0, tombstoneCount: 0 })
  })

  it('库里手改出的 __proto__ / 残缺条目：按键形状与三段复检丢弃，不给它遮蔽默认项或冒充映射的机会', async () => {
    const store = kvStore()
    store.kv.set(
      PR_MAP_KV_KEY,
      JSON.parse(
        '{"__proto__":{"upstream":"evil/x","fork":"evil/y","base":"main"},' +
          '"valueOf":{"upstream":"evil/x"}}'
      )
    )
    const map = createPrMapStore({ store })
    // '__proto__' 键形状不合格直接丢；'valueOf' 键合法但条目缺 fork/base——补全原型名也
    // 造不出可用映射，读侧复检同样丢弃（「不完整条目」正是 §4.4 要挡的形态）。
    for (const key of ['__proto__', 'valueOf']) {
      expect(await map.resolve([key])).toEqual({ entry: null, source: null, kvError: false })
    }
    const view = await map.list()
    expect(view.entries.map((entry) => entry.projectId)).toEqual(['deeptutor'])
    expect(view).toMatchObject({ runtimeCount: 0, tombstoneCount: 0 })
  })

  it('形状合法的 constructor 是真映射：写/列/解/删全程当普通键，默认项也不受影响', async () => {
    const store = kvStore()
    const map = createPrMapStore({ store })
    const up = await map.upsert({
      projectId: 'constructor',
      upstream: 'a/b',
      fork: 'c/d',
      base: 'dev'
    })
    expect(up.source).toBe('runtime')
    expect(await map.resolve(['constructor'])).toMatchObject({
      source: 'runtime',
      entry: { upstream: 'a/b', fork: 'c/d', base: 'dev' }
    })
    // 此前 list 的第二轮用 `base[key]` 判重——'constructor' 撞上原型直接 continue，
    // 生效映射在视图里凭空消失（视图与 resolve 从此各说各话）。
    expect((await map.list()).entries.map((entry) => entry.projectId)).toEqual([
      'constructor',
      'deeptutor'
    ])
    // 不在默认项里 → 物理删、不立 tombstone（无原型字典后这条判定不许翻转）。
    const out = await map.remove({ projectId: 'constructor' })
    expect(out).toMatchObject({ changed: true, tombstoned: false, entryCount: 0 })
    expect(await map.resolve(['constructor'])).toEqual({
      entry: null,
      source: null,
      kvError: false
    })
    expect((await map.resolve(['deeptutor'])).source).toBe('default')
  })

  it('等价判据也不吃原型：constructor 键写回「默认项三段」仍按真覆盖落 runtime', async () => {
    const map = createPrMapStore({ store: kvStore() })
    const up = await map.upsert({
      projectId: 'constructor',
      upstream: 'HKUDS/DeepTutor',
      fork: 'wmym/DeepTutor',
      base: 'dev'
    })
    expect(up.source).toBe('runtime')
  })
})
