// D45 请求面（fleet.setPrMap / fleet.prMap）的 worker 侧回归。
// 单元层（worker/host/pr-map.mjs）验的是校验器本身，这里验的是**面板拿到的那一份**：
// 写入口不能有 PR 副作用（简报硬要求），拒绝时的审计与错误消息只能有字段名 + 枚举 reason + 长度，
// 视图面要能把「运行期覆盖」和「源码默认」区分开（审核人判断自己配过没配过的唯一依据）。

import { describe, expect, it, vi } from 'vitest'

import activate from '../main.mjs'
import { createFleetStore } from '../store/fleet-store.mjs'
import { REQUESTS } from '../../shared/fleet-protocol.mjs'
import {
  PR_MAP_DELETE_KEYS,
  PR_MAP_DELETE_REQUEST,
  PR_MAP_ENTRY_MAX,
  PR_MAP_KV_KEY,
  PR_MAP_SET_KEYS,
  PR_PROJECT_MAP
} from './pr-map.mjs'

const MISSING_MODULE_URL = new URL('../__definitely_missing_module__.mjs', import.meta.url)

const UUID = '741081f7-3047-43fa-b265-90af0fc830f1'

/** 最小 fake orca：只给 activate 触碰的面（secrets.get 挂探针，用来证明写映射不会去开 PR）。 */
function fakeOrca() {
  const handlers = new Map()
  const secretsGet = vi.fn(async () => null)
  const orca = {
    api: { major: 1, minor: 12 },
    host: { call: vi.fn(async () => ({})), has: vi.fn(() => false) },
    panels: {
      handle: vi.fn((name, handler) => handlers.set(name, handler)),
      post: vi.fn()
    },
    events: { on: vi.fn() },
    storage: { get: vi.fn(async () => null), set: vi.fn(), delete: vi.fn(), keys: vi.fn() },
    secrets: { get: secretsGet, set: vi.fn(), delete: vi.fn() }
  }
  return { orca, handlers, secretsGet }
}

/** 审计按写入顺序读（listAudits 默认新→旧）。 */
async function audits(store) {
  const rows = await store.listAudits({ limit: 500 })
  return rows.slice().sort((a, b) => a.id - b.id)
}

async function boot() {
  const fake = fakeOrca()
  const store = await createFleetStore(':memory:')
  const ctx = await activate(fake.orca, {
    store,
    schedulerModuleUrl: MISSING_MODULE_URL,
    pollIntervalMs: 3_600_000
  })
  return {
    fake,
    store,
    prMap: fake.handlers.get(REQUESTS.prMap),
    setPrMap: fake.handlers.get(REQUESTS.setPrMap),
    prMapDelete: fake.handlers.get(PR_MAP_DELETE_REQUEST),
    stop: () => ctx.observer.stop()
  }
}

describe('D45 fleet.setPrMap / fleet.prMap 请求面', () => {
  it('写入合法映射：返回 entry/entryCount/source，视图里这条是 runtime，且完全不碰 token/PR', async () => {
    const { fake, store, prMap, setPrMap, stop } = await boot()
    try {
      const out = await setPrMap({
        projectId: UUID,
        upstream: 'HKUDS/DeepTutor',
        fork: 'wmym/DeepTutor',
        base: 'dev'
      })
      expect(out).toMatchObject({
        ok: true,
        entryCount: 1,
        source: 'runtime',
        entry: { projectId: UUID, upstream: 'HKUDS/DeepTutor', fork: 'wmym/DeepTutor', base: 'dev' }
      })
      const view = await prMap({})
      expect(view.ok).toBe(true)
      expect(view.entries.find((entry) => entry.projectId === UUID)).toMatchObject({
        source: 'runtime',
        overridden: false,
        base: 'dev'
      })
      expect(view.entries.find((entry) => entry.projectId === 'deeptutor').source).toBe('default')
      expect(view).toMatchObject({ kvUsable: true, kvReadError: false, kvKey: PR_MAP_KV_KEY })
      // 纯配置面：不开 PR、不读 token，审计里只有 pr.map.set。
      expect(fake.secretsGet).not.toHaveBeenCalled()
      const kinds = (await audits(store)).map((row) => row.kind)
      expect(kinds).toContain('pr.map.set')
      expect(kinds).not.toContain('pr.created')
      expect(kinds).not.toContain('pr.skipped')
      expect((await audits(store)).find((row) => row.kind === 'pr.map.set').detail).toMatchObject({
        projectId: UUID,
        kvKey: PR_MAP_KV_KEY,
        entryCount: 1
      })
    } finally {
      stop()
      await store.close()
    }
  })

  it('同键覆盖源码默认：视图只留一条且 source=runtime / overridden=true', async () => {
    const { store, prMap, setPrMap, stop } = await boot()
    try {
      const before = await prMap({})
      expect(before.entries).toEqual([
        {
          ...PR_PROJECT_MAP.deeptutor,
          projectId: 'deeptutor',
          source: 'default',
          overridden: false
        }
      ])
      await setPrMap({
        projectId: 'DeepTutor',
        upstream: 'other/Up',
        fork: 'me/Down',
        base: 'main'
      })
      const after = await prMap({})
      expect(after.entries).toHaveLength(1)
      expect(after.entries[0]).toMatchObject({
        projectId: 'deeptutor',
        upstream: 'other/Up',
        source: 'runtime',
        overridden: true
      })
      expect(after.runtimeCount).toBe(1)
      expect(after.defaultCount).toBe(1)
    } finally {
      stop()
      await store.close()
    }
  })

  it('形状不合格：拒绝执行 + 记 pr.map.rejected（只有 field/reason/length/face），消息不回显原文，库里不留脏值', async () => {
    const { store, prMap, setPrMap, stop } = await boot()
    try {
      await setPrMap({ projectId: 'p1', upstream: 'a/b', fork: 'c/d', base: 'dev' })
      const evil = 'a/b;$(id)'
      const message = await setPrMap({
        projectId: 'p2',
        upstream: evil,
        fork: 'c/d',
        base: 'dev'
      }).then(
        () => '',
        (cause) => cause.message
      )
      expect(message).toMatch(/upstream/)
      expect(message).toMatch(/shell_meta/)
      expect(message).not.toContain(evil)
      expect(message).not.toContain(evil.slice(0, 6))
      const rejected = (await audits(store)).find((row) => row.kind === 'pr.map.rejected')
      expect(rejected.detail).toEqual({
        field: 'upstream',
        reason: 'shell_meta',
        length: evil.length,
        face: 'fleet.setPrMap'
      })
      // 脏值一条都没落：上一条好映射原样还在。
      const view = await prMap({})
      expect(view.entries.map((entry) => entry.projectId)).toEqual(['deeptutor', 'p1'])
      expect(JSON.stringify(await audits(store))).not.toContain(evil)
    } finally {
      stop()
      await store.close()
    }
  })

  it('入参不是对象 / 缺字段：同样按闭集拒绝，不做部分写入', async () => {
    const { store, setPrMap, stop } = await boot()
    try {
      for (const bad of [undefined, 'x', 42, ['a'], { projectId: 'p1' }]) {
        await expect(setPrMap(bad)).rejects.toThrow(/fleet\.setPrMap/)
      }
      const rejected = (await audits(store)).filter((row) => row.kind === 'pr.map.rejected')
      expect(rejected.map((row) => row.detail.reason)).toEqual([
        'bad_payload',
        'bad_payload',
        'bad_payload',
        'bad_payload',
        'missing'
      ])
      expect(
        rejected.every((row) => Object.keys(row.detail).join() === 'field,reason,length,face')
      ).toBe(true)
    } finally {
      stop()
      await store.close()
    }
  })
})

/**
 * D59 fleet.prMapDelete 请求面。验的是**面板拿到的那一份**：注销源码默认项必须真的让它失效
 * （越权面就堵在这一步），返回与审计只回结构不回被删的映射内容，并且注销同样是纯配置面——
 * 不读 token、不开 PR。
 */
describe('D59 fleet.prMapDelete / fleet.prMap 的 tombstone 计数', () => {
  it('注销源码默认键：视图不再透出 deeptutor 且 tombstoneCount=1，完全不碰 token/PR', async () => {
    const { fake, store, prMap, prMapDelete, stop } = await boot()
    try {
      const before = await prMap({})
      expect(before.entries.map((entry) => entry.projectId)).toEqual(['deeptutor'])
      const out = await prMapDelete({ projectId: 'DeepTutor' }) // 键大小写与写入口一样归一
      expect(out).toEqual({
        ok: true,
        projectId: 'deeptutor',
        tombstoned: true,
        changed: true,
        entryCount: 0,
        tombstoneCount: 1
      })
      const after = await prMap({})
      expect(after.entries).toEqual([])
      expect(after).toMatchObject({
        tombstoneCount: 1,
        defaultCount: 1,
        runtimeCount: 0,
        kvUsable: true,
        kvReadError: false,
        kvKey: PR_MAP_KV_KEY,
        maxEntries: PR_MAP_ENTRY_MAX
      })
      // 库里只剩标记条目（被删的 upstream/fork/base 不再留着）。
      expect(await store.kvGet(PR_MAP_KV_KEY)).toEqual({ deeptutor: { source: 'tombstone' } })
      expect(fake.secretsGet).not.toHaveBeenCalled()
      const kinds = (await audits(store)).map((row) => row.kind)
      expect(kinds).toContain('pr.map.delete')
      expect(kinds).not.toContain('pr.created')
      expect(kinds).not.toContain('pr.skipped')
    } finally {
      stop()
      await store.close()
    }
  })

  it('注销后同键再写入：tombstone 被撤销，这条重新是生效的 runtime 映射', async () => {
    const { store, prMap, prMapDelete, setPrMap, stop } = await boot()
    try {
      await prMapDelete({ projectId: 'deeptutor' })
      const saved = await setPrMap({
        projectId: 'deeptutor',
        upstream: 'me/Up',
        fork: 'my/Down',
        base: 'main'
      })
      expect(saved).toMatchObject({ ok: true, entryCount: 1, source: 'runtime' })
      const view = await prMap({})
      expect(view.tombstoneCount).toBe(0)
      expect(view.entries).toEqual([
        {
          projectId: 'deeptutor',
          upstream: 'me/Up',
          fork: 'my/Down',
          base: 'main',
          source: 'runtime',
          overridden: true
        }
      ])
      expect(await store.kvGet(PR_MAP_KV_KEY)).toEqual({
        deeptutor: { upstream: 'me/Up', fork: 'my/Down', base: 'main' }
      })
    } finally {
      stop()
      await store.close()
    }
  })

  it('幂等语义：重复注销 changed=false、注销不存在的键也成功返回（不是错误）', async () => {
    const { store, prMapDelete, stop } = await boot()
    try {
      const first = await prMapDelete({ projectId: 'deeptutor' })
      const again = await prMapDelete({ projectId: 'deeptutor' })
      const missing = await prMapDelete({ projectId: 'never-configured' })
      expect(first).toMatchObject({ ok: true, changed: true, tombstoned: true })
      expect(again).toMatchObject({ ok: true, changed: false, tombstoned: true, tombstoneCount: 1 })
      expect(missing).toMatchObject({
        ok: true,
        changed: false,
        tombstoned: false,
        entryCount: 0,
        tombstoneCount: 1
      })
      // 三次都是 pr.map.delete（「已经是关的」不该混进拒绝里），changed 如实区分。
      const deletes = (await audits(store)).filter((row) => row.kind === 'pr.map.delete')
      expect(deletes.map((row) => row.detail.changed)).toEqual([true, false, false])
    } finally {
      stop()
      await store.close()
    }
  })

  it('注销审计只记键名与结构计数，不含被删映射的 upstream/fork', async () => {
    const { store, prMapDelete, setPrMap, stop } = await boot()
    try {
      await setPrMap({
        projectId: UUID,
        upstream: 'HKUDS/DeepTutor',
        fork: 'wmym/DeepTutor',
        base: 'dev'
      })
      const removed = await prMapDelete({ projectId: UUID })
      expect(removed).toMatchObject({ ok: true, tombstoned: false, changed: true, entryCount: 0 })
      const row = (await audits(store)).find((entry) => entry.kind === 'pr.map.delete')
      expect(row.detail).toEqual({
        projectId: UUID,
        tombstoned: false,
        changed: true,
        entryCount: 0,
        tombstoneCount: 0,
        kvKey: PR_MAP_KV_KEY
      })
      expect(JSON.stringify(row.detail)).not.toContain('DeepTutor')
    } finally {
      stop()
      await store.close()
    }
  })

  it('非法键 / 非对象入参：拒绝执行 + 记 pr.map.rejected，错误与审计都不回显原文', async () => {
    const { store, prMapDelete, stop } = await boot()
    try {
      const evil = 'a/b;$(id)'
      const message = await prMapDelete({ projectId: evil }).then(
        () => '',
        (cause) => cause.message
      )
      expect(message).toMatch(/projectId/)
      expect(message).toMatch(/shell_meta/)
      expect(message).toContain('fleet.prMapDelete:')
      expect(message).not.toContain(evil)
      for (const bad of [undefined, 'x', 42, ['a'], {}]) {
        await expect(prMapDelete(bad)).rejects.toThrow(/fleet\.prMapDelete/)
      }
      const rejected = (await audits(store)).filter((row) => row.kind === 'pr.map.rejected')
      expect(rejected.map((row) => row.detail.reason)).toEqual([
        'shell_meta',
        'bad_payload',
        'bad_payload',
        'bad_payload',
        'bad_payload',
        'missing'
      ])
      expect(
        rejected.every((row) => Object.keys(row.detail).join() === 'field,reason,length,face')
      ).toBe(true)
      expect(JSON.stringify(await audits(store))).not.toContain(evil)
    } finally {
      stop()
      await store.close()
    }
  })

  it('写满 64 条：报错给出可注销条数，注销一条后请求面立刻能写（映射面不再被锁死）', async () => {
    const { store, prMap, prMapDelete, setPrMap, stop } = await boot()
    try {
      for (let index = 0; index < PR_MAP_ENTRY_MAX; index += 1) {
        await setPrMap({ projectId: `p${index}`, upstream: 'a/b', fork: 'c/d', base: 'dev' })
      }
      const message = await setPrMap({
        projectId: 'overflow',
        upstream: 'a/b',
        fork: 'c/d',
        base: 'dev'
      }).then(
        () => '',
        (cause) => cause.message
      )
      expect(message).toMatch(/too_many_entries/)
      expect(message).toContain(
        `可先用 fleet.prMapDelete 注销这 ${PR_MAP_ENTRY_MAX} 条里的至少 1 条`
      )
      await prMapDelete({ projectId: 'p0' })
      const saved = await setPrMap({
        projectId: 'overflow',
        upstream: 'a/b',
        fork: 'c/d',
        base: 'dev'
      })
      expect(saved.entryCount).toBe(PR_MAP_ENTRY_MAX)
      const view = await prMap({})
      expect(view.runtimeCount).toBe(PR_MAP_ENTRY_MAX)
      expect(view.entries.map((entry) => entry.projectId)).not.toContain('p0')
    } finally {
      stop()
      await store.close()
    }
  })
})

/**
 * D68 面板侧读数：审计 §47.1 的 A/B/E/F 四步就是在请求面上读出来的，所以这里按取证表的形状断言。
 * 修好的是**可观测性**不是权限：`resolve()` 从头到尾给同一个值，面板看到的 `source` / `overridden`
 * 才是这次要还回来的事实。判据单向（等价只在 `fleet.setPrMap` 生效），注销面的 tombstone 与幂等不动。
 */
describe('D68 fleet.setPrMap 等价复原：fleet.prMap 视图回到纯默认项', () => {
  const AS_DEFAULT = { upstream: 'HKUDS/DeepTutor', fork: 'wmym/DeepTutor', base: 'dev' }

  it('A 注销前 → B 注销 → E 原值写回 → F 复原后：F 与 A 逐字相同（source=default、overridden=false）', async () => {
    const { store, prMap, prMapDelete, setPrMap, stop } = await boot()
    try {
      // A
      const before = await prMap({})
      expect(before.entries).toEqual([
        { ...AS_DEFAULT, projectId: 'deeptutor', source: 'default', overridden: false }
      ])
      expect(before).toMatchObject({ runtimeCount: 0, tombstoneCount: 0, defaultCount: 1 })
      // B
      expect(await prMapDelete({ projectId: 'deeptutor' })).toMatchObject({
        ok: true,
        tombstoned: true,
        changed: true,
        entryCount: 0,
        tombstoneCount: 1
      })
      // E
      const saved = await setPrMap({ projectId: 'deeptutor', ...AS_DEFAULT })
      expect(saved).toMatchObject({ ok: true, entryCount: 0, source: 'default' })
      expect(saved.entry).toMatchObject({
        projectId: 'deeptutor',
        ...AS_DEFAULT,
        source: 'default'
      })
      // F
      const after = await prMap({})
      expect(after.entries).toEqual(before.entries)
      expect(after).toMatchObject({ runtimeCount: 0, tombstoneCount: 0, defaultCount: 1 })
      // 库里不再留这个键：缺陷的根就是「KV 里出现过就再也回不去」。
      expect(await store.kvGet(PR_MAP_KV_KEY)).toEqual({})
      // pr.map.set 审计如实记下这条落在默认层（映射值不是凭据，entry 允许回显）。
      const set = (await audits(store)).find((row) => row.kind === 'pr.map.set')
      expect(set.detail).toMatchObject({ projectId: 'deeptutor', source: 'default', entryCount: 0 })
    } finally {
      stop()
      await store.close()
    }
  })

  it('真覆盖走面板：注销后写回不等价的三段，F 仍然 runtime + overridden（等价判据不许吞掉真覆盖）', async () => {
    const { store, prMap, prMapDelete, setPrMap, stop } = await boot()
    try {
      await prMapDelete({ projectId: 'deeptutor' })
      const saved = await setPrMap({ projectId: 'deeptutor', ...AS_DEFAULT, base: 'main' })
      expect(saved).toMatchObject({ ok: true, entryCount: 1, source: 'runtime' })
      const view = await prMap({})
      expect(view.entries).toEqual([
        { ...AS_DEFAULT, base: 'main', projectId: 'deeptutor', source: 'runtime', overridden: true }
      ])
      expect(view).toMatchObject({ runtimeCount: 1, tombstoneCount: 0 })
      expect(await store.kvGet(PR_MAP_KV_KEY)).toEqual({
        deeptutor: { ...AS_DEFAULT, base: 'main' }
      })
    } finally {
      stop()
      await store.close()
    }
  })

  it('防绕过走面板：等价写回后立刻注销，视图仍不透出该键、tombstoneCount=1', async () => {
    const { store, prMap, prMapDelete, setPrMap, stop } = await boot()
    try {
      await setPrMap({ projectId: 'deeptutor', ...AS_DEFAULT }) // 等价 → 键退回 KV 之外
      expect((await prMap({})).tombstoneCount).toBe(0)
      const out = await prMapDelete({ projectId: 'deeptutor' })
      expect(out).toMatchObject({ ok: true, tombstoned: true, changed: true, tombstoneCount: 1 })
      // 封锁面还在：注销之后 approve 只能落 pr.skipped。
      expect((await prMap({})).entries).toEqual([])
      expect(await store.kvGet(PR_MAP_KV_KEY)).toEqual({ deeptutor: { source: 'tombstone' } })
    } finally {
      stop()
      await store.close()
    }
  })

  it('缺陷遗留态自愈走面板：库里已有等价的 runtime 条目，重写一次即回到 default', async () => {
    const { store, prMap, setPrMap, stop } = await boot()
    try {
      // 真机现在就是这个形状（T-116 的 F 步）：KV 里躺着一条与默认项等价的覆盖。
      await store.kvSet(PR_MAP_KV_KEY, { deeptutor: { ...AS_DEFAULT } })
      expect((await prMap({})).entries[0]).toMatchObject({ source: 'runtime', overridden: true })
      await setPrMap({ projectId: 'deeptutor', ...AS_DEFAULT })
      const view = await prMap({})
      expect(view.entries[0]).toMatchObject({ source: 'default', overridden: false })
      expect(view).toMatchObject({ runtimeCount: 0, tombstoneCount: 0 })
    } finally {
      stop()
      await store.close()
    }
  })
})

/**
 * F-738 拒绝面的审计维度。kind 仍是 `pr.map.rejected`（观测面已有按 kind 过滤的用法，不新增 kind），
 * 两面靠 `detail.face` 分开；`note` 只进消息不进审计——未知键名是调用方自己写的字符串，而审计表要
 * 长期留存并被全文检索，持久面上只留枚举与计数。
 */
describe('F-738 pr.map.rejected 的 face 与 note 边界', () => {
  const GOOD_MAP = { projectId: 'p1', upstream: 'a/b', fork: 'c/d', base: 'dev' }
  const rejectedDetails = async (store) =>
    (await audits(store)).filter((r) => r.kind === 'pr.map.rejected').map((r) => r.detail)
  const messageOf = (promise) =>
    promise.then(
      () => '',
      (cause) => cause.message
    )

  it('两面各一条值断言：face 分别是 fleet.setPrMap / fleet.prMapDelete（不是存在性）', async () => {
    const { store, setPrMap, prMapDelete, stop } = await boot()
    try {
      await expect(setPrMap({ ...GOOD_MAP, force: true })).rejects.toThrow(/fleet\.setPrMap/)
      await expect(prMapDelete({ projectId: 'p1', cascade: true })).rejects.toThrow(
        /fleet\.prMapDelete/
      )
      const details = await rejectedDetails(store)
      expect(details).toEqual([
        { field: 'payload', reason: 'unknown_keys', length: 1, face: 'fleet.setPrMap' },
        { field: 'payload', reason: 'unknown_keys', length: 1, face: 'fleet.prMapDelete' }
      ])
      expect([...new Set(details.map((detail) => Object.keys(detail).join()))]).toEqual([
        'field,reason,length,face'
      ])
    } finally {
      stop()
      await store.close()
    }
  })

  it('形状类拒绝（shell_meta）同样带 face——不许只在未知键这一条上带', async () => {
    const { store, setPrMap, prMapDelete, stop } = await boot()
    try {
      await expect(setPrMap({ ...GOOD_MAP, upstream: 'a/b;$(id)' })).rejects.toThrow(/shell_meta/)
      await expect(prMapDelete({ projectId: 'a/b;$(id)' })).rejects.toThrow(/shell_meta/)
      const details = await rejectedDetails(store)
      expect(details.map((detail) => detail.face)).toEqual(['fleet.setPrMap', 'fleet.prMapDelete'])
      expect(details.map((detail) => `${detail.field}:${detail.reason}`)).toEqual([
        'upstream:shell_meta',
        'projectId:shell_meta'
      ])
    } finally {
      stop()
      await store.close()
    }
  })

  it('note 不落库：哨兵键名进 Error.message，绝不进审计；两段「只接受」清单逐字未动', async () => {
    const { store, setPrMap, prMapDelete, stop } = await boot()
    const sentinel = 'sentinelKeyXYZ'
    try {
      const setMessage = await messageOf(setPrMap({ ...GOOD_MAP, [sentinel]: 'v' }))
      const deleteMessage = await messageOf(prMapDelete({ projectId: 'p1', [sentinel]: 1 }))
      expect(setMessage).toContain(sentinel)
      expect(deleteMessage).toContain(sentinel)
      expect(setMessage).toContain('只接受 projectId | upstream | fork | base')
      expect(deleteMessage).toContain('只接受 projectId')
      expect(JSON.stringify(await audits(store))).not.toContain(sentinel)
      // 持久面上只有枚举与计数：detail 里压根没有 note 这个键，不是「有键但留空」。
      expect((await rejectedDetails(store)).every((detail) => !('note' in detail))).toBe(true)
    } finally {
      stop()
      await store.close()
    }
  })

  it('bad_payload 的清单从 PR_MAP_SET_KEYS / PR_MAP_DELETE_KEYS 拼出（加合法键则旧文案必红）', async () => {
    const { store, setPrMap, prMapDelete, stop } = await boot()
    const text =
      `入参必须是对象（写入口 { ${PR_MAP_SET_KEYS.join(', ')} }，` +
      `注销面 { ${PR_MAP_DELETE_KEYS.join(', ')} }）`
    try {
      expect(await messageOf(setPrMap(undefined))).toBe(`fleet.setPrMap: ${text}（bad_payload）`)
      expect(await messageOf(prMapDelete(42))).toBe(`fleet.prMapDelete: ${text}（bad_payload）`)
      expect(await messageOf(setPrMap(['a']))).toBe(`fleet.setPrMap: ${text}（bad_payload）`)
      expect((await rejectedDetails(store)).map((detail) => detail.face)).toEqual([
        'fleet.setPrMap',
        'fleet.prMapDelete',
        'fleet.setPrMap'
      ])
    } finally {
      stop()
      await store.close()
    }
  })
})
