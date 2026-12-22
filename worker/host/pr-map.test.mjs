// D45 worker/host/pr-map.mjs 单测。核心不是「能不能配」，而是**注入面**与**读侧可信度**：
// 映射值会变成 `git push https://github.com/<fork>.git` 的位置参数与 API 的 URL 段，
// 所以校验必须是闭集白名单；而 KV 里的值可能被人工 sqlite3 改过，读侧要再校验一遍。
// 断言只看形状与枚举 reason，错误消息绝不回显可疑输入原文。

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { createFleetStore } from '../store/fleet-store.mjs'
import {
  PR_MAP_ENTRY_MAX,
  PR_MAP_KV_KEY,
  PR_MAP_REJECT_REASONS,
  PR_PROJECT_MAP,
  PrMapValidationError,
  createPrMapStore,
  validatePrMapInput
} from './pr-map.mjs'

/** 最小 KV 替身（生产用 store 契约的 kvGet/kvSet 扩展）。`sets` 用来证明幂等路径一次写都不发。 */
function kvStore({ throws = null } = {}) {
  const kv = new Map()
  const fake = {
    kv,
    sets: 0,
    async kvGet(key) {
      if (throws) throw new Error(throws)
      return kv.has(key) ? JSON.parse(JSON.stringify(kv.get(key))) : null
    },
    async kvSet(key, value) {
      fake.sets += 1
      kv.set(key, value)
    }
  }
  return fake
}

const GOOD = {
  projectId: '741081f7-3047-43fa-b265-90af0fc830f1',
  upstream: 'HKUDS/DeepTutor',
  fork: 'wmym/DeepTutor',
  base: 'dev'
}

describe('D45 兜底默认映射（源码字面量退化成的默认，逐字不变）', () => {
  it('默认只有 deeptutor，三段值与 D45 之前完全一致', () => {
    expect(Object.keys(PR_PROJECT_MAP)).toEqual(['deeptutor'])
    expect(PR_PROJECT_MAP.deeptutor).toEqual({
      upstream: 'HKUDS/DeepTutor',
      fork: 'wmym/DeepTutor',
      base: 'dev'
    })
    // 兜底不可被调用方改写（approve 路径与 pr-map 内部共用同一份）。
    expect(Object.isFrozen(PR_PROJECT_MAP)).toBe(true)
    expect(() => {
      PR_PROJECT_MAP.evil = { upstream: 'a/b', fork: 'c/d', base: 'main' }
    }).toThrow(TypeError)
  })
})

describe('D45 validatePrMapInput 形状闭集', () => {
  it('合法形状通过并把项目键归一为小写', () => {
    const out = validatePrMapInput({ ...GOOD, projectId: ' 741081F7-3047 ' })
    expect(out).toEqual({
      ok: true,
      entry: {
        projectId: '741081f7-3047',
        upstream: 'HKUDS/DeepTutor',
        fork: 'wmym/DeepTutor',
        base: 'dev'
      }
    })
  })

  it('带斜杠的分支名与下划线/点号仓库名都算合法', () => {
    expect(
      validatePrMapInput({
        projectId: 'p1',
        upstream: 'a/b_c.d',
        fork: 'e/f-g',
        base: 'release/1.0'
      }).ok
    ).toBe(true)
  })

  /**
   * (输入补丁 → 字段, reason)：空白 / 路径穿越 / shell 元字符 / 选项注入 / 形状错。
   * reason 按 checkCommon → 深检的**先后**写：带空白的先落 has_whitespace，
   * 带元字符的先落 shell_meta，只有两者都不沾的才轮到 git ref / repo 形状规则。
   */
  const rejected = [
    [{ upstream: 'HKUD S/DeepTutor' }, 'upstream', 'has_whitespace'],
    [{ upstream: 'HKUDS/Deep\nTutor' }, 'upstream', 'has_whitespace'],
    [{ fork: 'a/b\tc' }, 'fork', 'has_whitespace'],
    [{ projectId: 'my project' }, 'projectId', 'has_whitespace'],
    [{ fork: 'a;rm -rf /' }, 'fork', 'has_whitespace'],
    [{ upstream: 'a|cat /etc/passwd' }, 'upstream', 'has_whitespace'],
    [{ upstream: '..evil/x' }, 'upstream', 'dot_dot'],
    [{ upstream: 'a/..%2f' }, 'upstream', 'shell_meta'],
    [{ fork: 'a/..b' }, 'fork', 'dot_dot'],
    [{ fork: 'a;rm' }, 'fork', 'shell_meta'],
    [{ upstream: 'a|cat/x' }, 'upstream', 'shell_meta'],
    [{ fork: 'a`id`' }, 'fork', 'shell_meta'],
    [{ fork: 'a$(id)' }, 'fork', 'shell_meta'],
    [{ fork: "a'b" }, 'fork', 'shell_meta'],
    [{ fork: 'a"b' }, 'fork', 'shell_meta'],
    [{ fork: 'a\\b' }, 'fork', 'shell_meta'],
    [{ fork: 'a>b' }, 'fork', 'shell_meta'],
    [{ fork: 'a&&b/c' }, 'fork', 'shell_meta'],
    [{ fork: 'a\nb/c' }, 'fork', 'has_whitespace'],
    [{ upstream: '-oProxyCommand/x' }, 'upstream', 'not_owner_repo'],
    [{ base: '--help' }, 'base', 'bad_ref'],
    [{ base: 'de v' }, 'base', 'has_whitespace'],
    [{ base: 'a..b' }, 'base', 'dot_dot'],
    [{ base: 'dev/' }, 'base', 'bad_ref'],
    [{ base: 'a//b' }, 'base', 'bad_ref'],
    [{ base: 'HEAD.lock' }, 'base', 'bad_ref'],
    [{ base: 'a@{1}' }, 'base', 'shell_meta'],
    [{ upstream: 'just-a-name' }, 'upstream', 'not_owner_repo'],
    [{ upstream: 'a/b/c' }, 'upstream', 'not_owner_repo'],
    [{ upstream: 'a//b' }, 'upstream', 'not_owner_repo'],
    [{ upstream: 'a/b.' }, 'upstream', 'not_owner_repo'],
    [{ upstream: 'a/b-' }, 'upstream', 'not_owner_repo'],
    [{ projectId: '_leading' }, 'projectId', 'bad_key_shape'],
    [{ projectId: '-d' }, 'projectId', 'bad_key_shape'],
    [{ upstream: '' }, 'upstream', 'empty'],
    [{ upstream: undefined }, 'upstream', 'missing'],
    [{ upstream: 42 }, 'upstream', 'missing'],
    [{ base: 'x'.repeat(101) }, 'base', 'too_long'],
    [{ projectId: 'p'.repeat(129) }, 'projectId', 'too_long'],
    [{ fork: `${'a'.repeat(60)}/${'b'.repeat(61)}` }, 'fork', 'too_long']
  ]
  for (const [patch, field, reason] of rejected) {
    it(`拒绝 ${field}: ${JSON.stringify(patch[field] ?? null)} → ${reason}`, () => {
      const out = validatePrMapInput({ ...GOOD, ...patch })
      expect(out).toMatchObject({ ok: false, field, reason })
      if (out.ok) throw new Error('不该通过')
      expect(PR_MAP_REJECT_REASONS).toContain(out.reason)
      // 长度是唯一安全的线索：除「压根没给值」外都得报得出多长，否则审计等于没说。
      if (reason !== 'missing' && reason !== 'empty') expect(out.length).toBeGreaterThan(0)
    })
  }

  it('非对象入参 → bad_payload', () => {
    for (const bad of [undefined, null, 'x', 42, ['a']]) {
      expect(validatePrMapInput(bad)).toMatchObject({ ok: false, reason: 'bad_payload' })
    }
  })

  it('reason 是闭集，且错误消息与审计字段都不含输入内容', () => {
    const secrets = ['HKUD S/x', 'a;rm -rf /', 'a`id`', 'x'.repeat(300)]
    for (const value of secrets) {
      const out = validatePrMapInput({ ...GOOD, upstream: value })
      expect(out.ok).toBe(false)
      const { field, reason, length } = out
      expect(PR_MAP_REJECT_REASONS).toContain(out.reason)
      const error = new PrMapValidationError(field, reason, length, { face: 'fleet.setPrMap' })
      for (const secret of secrets) {
        expect(error.message).not.toContain(secret.slice(0, 12))
      }
      expect(error.message).toContain('输入内容不回显')
    }
  })
})

describe('D45 createPrMapStore：运行期覆盖默认', () => {
  it('没有 KV 数据时只有默认条目，source=default', async () => {
    const map = createPrMapStore({ store: kvStore() })
    const view = await map.list()
    expect(view.entries).toEqual([
      { ...PR_PROJECT_MAP.deeptutor, projectId: 'deeptutor', source: 'default', overridden: false }
    ])
    expect(view).toMatchObject({
      runtimeCount: 0,
      defaultCount: 1,
      kvUsable: true,
      kvReadError: false
    })
  })

  it('运行期写新键：命中且 source=runtime；默认条目仍在', async () => {
    const store = kvStore()
    const map = createPrMapStore({ store })
    const saved = await map.upsert(GOOD)
    expect(saved).toMatchObject({ entryCount: 1, source: 'runtime' })
    expect(saved.entry).toEqual({ ...GOOD, source: 'runtime' })
    // 落库形状：单键 JSON 对象，人工可读可导出。
    expect([...store.kv.keys()]).toEqual([PR_MAP_KV_KEY])
    expect(store.kv.get(PR_MAP_KV_KEY)).toEqual({
      [GOOD.projectId]: { upstream: GOOD.upstream, fork: GOOD.fork, base: GOOD.base }
    })
    const resolved = await map.resolve([GOOD.projectId])
    expect(resolved).toMatchObject({ source: 'runtime', entry: { upstream: GOOD.upstream } })
    const view = await map.list()
    expect(view.entries.map((entry) => [entry.projectId, entry.source])).toEqual([
      [GOOD.projectId, 'runtime'],
      ['deeptutor', 'default']
    ])
  })

  it('运行期覆盖同键的默认：只留一条，来源记 runtime + overridden', async () => {
    const map = createPrMapStore({ store: kvStore() })
    await map.upsert({
      projectId: 'DeepTutor',
      upstream: 'other/Up',
      fork: 'me/Down',
      base: 'main'
    })
    const resolved = await map.resolve(['deeptutor'])
    expect(resolved).toMatchObject({
      source: 'runtime',
      entry: { upstream: 'other/Up', fork: 'me/Down', base: 'main' }
    })
    const view = await map.list()
    expect(view.entries).toHaveLength(1)
    expect(view.entries[0]).toMatchObject({
      projectId: 'deeptutor',
      source: 'runtime',
      overridden: true
    })
  })

  it('候选键按优先级：projectId 命中优先于快照项目名', async () => {
    const map = createPrMapStore({ store: kvStore() })
    await map.upsert({ ...GOOD, projectId: 'uuid-1' })
    const byBoth = await map.resolve(['uuid-1', 'deeptutor'])
    expect(byBoth.entry.upstream).toBe(GOOD.upstream)
    const byNameOnly = await map.resolve(['nope', 'deeptutor'])
    expect(byNameOnly).toMatchObject({ source: 'default', entry: { base: 'dev' } })
    expect(await map.resolve([])).toMatchObject({ entry: null, source: null })
    expect(await map.resolve([null, '', 'deeptutor'])).toMatchObject({ source: 'default' })
  })

  it('KV 被手改坏：坏条目丢弃而不是放行（读侧复检 = argv 面的第二道闸）', async () => {
    const store = kvStore()
    store.kv.set(PR_MAP_KV_KEY, {
      good: { upstream: 'a/b', fork: 'c/d', base: 'dev' },
      evil: { upstream: 'a/b; rm -rf /', fork: 'c/d', base: 'dev' },
      also: { upstream: 'a/b', fork: 'c/d', base: 'de v' },
      junk: 'not-an-object',
      nested: { upstream: { evil: 1 }, fork: 'c/d', base: 'dev' }
    })
    const map = createPrMapStore({ store })
    expect(await map.resolve(['evil'])).toMatchObject({ entry: null })
    expect(await map.resolve(['also'])).toMatchObject({ entry: null })
    expect(await map.resolve(['junk'])).toMatchObject({ entry: null })
    expect(await map.resolve(['nested'])).toMatchObject({ entry: null })
    expect((await map.resolve(['good'])).entry).toMatchObject({ upstream: 'a/b' })
    const view = await map.list()
    expect(view.entries.map((entry) => entry.projectId)).toEqual(['deeptutor', 'good'])
    expect(view.runtimeCount).toBe(1)
  })

  it('KV 整体不是对象（旧值/手滑）：按没有运行期覆盖处理', async () => {
    const store = kvStore()
    store.kv.set(PR_MAP_KV_KEY, 'oops')
    const map = createPrMapStore({ store })
    expect((await map.resolve(['deeptutor'])).source).toBe('default')
    expect(await map.runtime()).toEqual({ map: {}, kvError: false, persisted: true })
  })

  it('kvGet 抛错：resolve 仍拿到默认映射，并如实报 kvError（读坏 ≠ 没配）', async () => {
    const map = createPrMapStore({ store: kvStore({ throws: 'no kv table' }) })
    const resolved = await map.resolve(['deeptutor'])
    expect(resolved).toMatchObject({ source: 'default', kvError: true })
    expect(await map.list()).toMatchObject({ kvReadError: true, kvUsable: true })
    await expect(map.upsert(GOOD)).rejects.toThrow(/kv_unavailable/)
  })

  it('store 没有 kv 方法（内存兜底）：canPersist=false，写入口明确拒绝', async () => {
    const map = createPrMapStore({ store: {} })
    expect(map.canPersist).toBe(false)
    expect((await map.list()).kvUsable).toBe(false)
    await expect(map.upsert(GOOD)).rejects.toThrow(/kv_unavailable/)
    expect((await map.resolve(['deeptutor'])).source).toBe('default')
  })

  it('条目数封顶：超过 PR_MAP_ENTRY_MAX 拒绝且不落库', async () => {
    const store = kvStore()
    const map = createPrMapStore({ store, maxEntries: 2 })
    await map.upsert({ ...GOOD, projectId: 'p1' })
    await map.upsert({ ...GOOD, projectId: 'p2' })
    await expect(map.upsert({ ...GOOD, projectId: 'p3' })).rejects.toThrow(/too_many_entries/)
    expect(Object.keys(store.kv.get(PR_MAP_KV_KEY))).toEqual(['p1', 'p2'])
    expect(createPrMapStore({ store: kvStore() }).maxEntries).toBe(PR_MAP_ENTRY_MAX)
  })

  it('同键重写是覆盖不是追加（配置面可纠错）', async () => {
    const map = createPrMapStore({ store: kvStore() })
    await map.upsert({ ...GOOD, projectId: 'p1', base: 'dev' })
    const second = await map.upsert({ ...GOOD, projectId: 'p1', base: 'main' })
    expect(second.entryCount).toBe(1)
    expect((await map.resolve(['p1'])).entry.base).toBe('main')
  })
})

/**
 * D59 注销面。这一段的重点不是「能不能删」，而是**删除不能反过来恢复映射**：物理删只清掉运行期那层，
 * 源码默认项 `deeptutor` 会立刻重新透出，越权面（name 回退撞默认键 → 放行就 push 到别人的 fork）
 * 原样还在。所以命中默认键必须落 tombstone，并让 defaults 合并 / list() / resolve() 三处都跳过它。
 */
describe('D59 注销面 tombstone：源码默认项删得掉', () => {
  it('核心证明：默认键写 tombstone 后 list() 不再透出该项、resolve() 返回无映射', async () => {
    const store = kvStore()
    const map = createPrMapStore({ store })
    expect((await map.resolve(['deeptutor'])).source).toBe('default') // 注销前确实是接通的
    // 入参大小写归一（与写入口同一条键规则），返回值只有结构没有内容。
    const out = await map.remove({ projectId: 'DeepTutor' })
    expect(out).toEqual({
      projectId: 'deeptutor',
      tombstoned: true,
      changed: true,
      entryCount: 0,
      tombstoneCount: 1
    })
    // 落库形态：标记条目不带 upstream/fork/base（被删的那份不该继续躺在库里）。
    expect(store.kv.get(PR_MAP_KV_KEY)).toEqual({ deeptutor: { source: 'tombstone' } })
    const view = await map.list()
    expect(view.entries).toEqual([])
    expect(view).toMatchObject({ tombstoneCount: 1, runtimeCount: 0, defaultCount: 1 })
    expect(await map.resolve(['deeptutor'])).toEqual({ entry: null, source: null, kvError: false })
  })

  it('越权面的实际入口也堵住：projectId 未命中、回落到项目名时同样拿不到默认映射', async () => {
    const map = createPrMapStore({ store: kvStore() })
    await map.remove({ projectId: 'deeptutor' })
    // task-actions 的候选键顺序就是「UUID → 项目名小写」，这里给两个候选模拟真机那个 DeepTutor 项目。
    const resolved = await map.resolve([GOOD.projectId, 'deeptutor'])
    expect(resolved).toMatchObject({ entry: null, source: null })
  })

  it('注销只关掉命中的那个键，其余候选键照常解析（不误伤别的项目）', async () => {
    const map = createPrMapStore({ store: kvStore() })
    await map.upsert({ ...GOOD, projectId: 'p1' })
    await map.remove({ projectId: 'deeptutor' })
    expect((await map.resolve(['nope', 'p1'])).source).toBe('runtime')
    const view = await map.list()
    expect(view.entries.map((entry) => entry.projectId)).toEqual(['p1'])
    expect(view.tombstoneCount).toBe(1)
  })

  it('同键再 upsert 撤销 tombstone 并恢复生效（改指 = 重新启用）', async () => {
    const store = kvStore()
    const map = createPrMapStore({ store })
    await map.remove({ projectId: 'deeptutor' })
    const saved = await map.upsert({
      projectId: 'DeepTutor',
      upstream: 'me/Up',
      fork: 'my/Down',
      base: 'main'
    })
    expect(saved).toMatchObject({ entryCount: 1, source: 'runtime' })
    expect(store.kv.get(PR_MAP_KV_KEY).deeptutor).not.toHaveProperty('source')
    expect(await map.resolve(['deeptutor'])).toMatchObject({
      source: 'runtime',
      entry: { upstream: 'me/Up', fork: 'my/Down', base: 'main' }
    })
    const view = await map.list()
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
  })

  it('纯运行期条目走物理删（没有第二层要遮蔽），KV 里不留残值', async () => {
    const store = kvStore()
    const map = createPrMapStore({ store })
    await map.upsert({ ...GOOD, projectId: 'p1' })
    const out = await map.remove({ projectId: 'p1' })
    expect(out).toEqual({
      projectId: 'p1',
      tombstoned: false,
      changed: true,
      entryCount: 0,
      tombstoneCount: 0
    })
    expect(store.kv.get(PR_MAP_KV_KEY)).toEqual({})
    expect(await map.resolve(['p1'])).toMatchObject({ entry: null })
    // 默认项没被注销，照常透出（物理删不会顺手关掉别的键）。
    expect((await map.list()).entries.map((entry) => entry.projectId)).toEqual(['deeptutor'])
  })

  it('注销正在覆盖默认项的运行期条目：一次调用同时清掉覆盖与默认透出', async () => {
    const store = kvStore()
    const map = createPrMapStore({ store })
    await map.upsert({ projectId: 'deeptutor', upstream: 'x/y', fork: 'z/w', base: 'dev' })
    const out = await map.remove({ projectId: 'deeptutor' })
    expect(out.tombstoned).toBe(true)
    expect(out.entryCount).toBe(0)
    expect(store.kv.get(PR_MAP_KV_KEY)).toEqual({ deeptutor: { source: 'tombstone' } })
    expect(await map.resolve(['deeptutor'])).toMatchObject({ entry: null })
  })

  it('幂等：重复注销同一键 changed=false 且不再写库', async () => {
    const store = kvStore()
    const map = createPrMapStore({ store })
    const first = await map.remove({ projectId: 'deeptutor' })
    const setsAfterFirst = store.sets
    const again = await map.remove({ projectId: 'deeptutor' })
    expect(first.changed).toBe(true)
    expect(again).toEqual({
      projectId: 'deeptutor',
      tombstoned: true,
      changed: false,
      entryCount: 0,
      tombstoneCount: 1
    })
    expect(store.sets).toBe(setsAfterFirst)
    expect(store.kv.get(PR_MAP_KV_KEY)).toEqual({ deeptutor: { source: 'tombstone' } })
  })

  it('注销不存在的键：幂等成功（changed=false / tombstoned=false），一次写都不发', async () => {
    const store = kvStore()
    const map = createPrMapStore({ store })
    const out = await map.remove({ projectId: 'never-configured' })
    expect(out).toEqual({
      projectId: 'never-configured',
      tombstoned: false,
      changed: false,
      entryCount: 0,
      tombstoneCount: 0
    })
    expect(store.sets).toBe(0)
    expect(store.kv.has(PR_MAP_KV_KEY)).toBe(false)
    // 「本来就不存在」不等于「被注销」：默认项不受影响。
    expect((await map.resolve(['never-configured', 'deeptutor'])).source).toBe('default')
  })

  it('键形状规则与写入口同一条：非法键按闭集拒绝，消息不回显内容', async () => {
    const map = createPrMapStore({ store: kvStore() })
    const secret = 'HKUDS/deep tutor' // 带空白与斜杠：被回显任何一段都看得出来
    const cases = [
      [undefined, 'missing'],
      [42, 'missing'],
      ['', 'empty'],
      ['   ', 'empty'],
      [secret, 'has_whitespace'],
      ['-d', 'bad_key_shape'],
      ['a..b', 'dot_dot'],
      ['p'.repeat(129), 'too_long']
    ]
    for (const [projectId, reason] of cases) {
      const error = await map.remove({ projectId }).then(
        () => null,
        (cause) => cause
      )
      expect(error).toBeInstanceOf(PrMapValidationError)
      expect(error.field).toBe('projectId')
      expect(error.reason).toBe(reason)
      expect(PR_MAP_REJECT_REASONS).toContain(error.reason)
      expect(error.message.startsWith('fleet.prMapDelete:')).toBe(true)
      expect(error.message).not.toContain(secret.slice(0, 10))
      expect(error.message).not.toContain('pppp')
    }
    for (const bad of [undefined, null, 'x', 42, ['a']]) {
      const error = await map.remove(bad).then(
        () => null,
        (cause) => cause
      )
      expect(error).toBeInstanceOf(PrMapValidationError)
      expect(error.reason).toBe('bad_payload')
    }
  })

  it('KV 读坏 / 无处落：注销明确拒绝，绝不假装已经关掉', async () => {
    const broken = createPrMapStore({ store: kvStore({ throws: 'no kv table' }) })
    await expect(broken.remove({ projectId: 'deeptutor' })).rejects.toThrow(/kv_unavailable/)
    // 读坏时默认项照旧（诚实：没注销成功就别说注销了），写入口同样拒绝。
    expect((await broken.resolve(['deeptutor'])).source).toBe('default')
    await expect(
      createPrMapStore({ store: {} }).remove({ projectId: 'deeptutor' })
    ).rejects.toThrow(/kv_unavailable/)
  })

  it('手改 KV 也能注销：标记被认出来；键形状不合格的标记直接丢弃', async () => {
    const store = kvStore()
    store.kv.set(PR_MAP_KV_KEY, {
      deeptutor: { source: 'tombstone' },
      'bad key': { source: 'tombstone' },
      p1: { upstream: 'a/b', fork: 'c/d', base: 'dev' }
    })
    const map = createPrMapStore({ store })
    expect(await map.resolve(['deeptutor'])).toMatchObject({ entry: null })
    const view = await map.list()
    expect(view.entries.map((entry) => entry.projectId)).toEqual(['p1'])
    expect(view).toMatchObject({ tombstoneCount: 1, runtimeCount: 1 })
  })

  it('标记与映射混在一起（有人手改成「既标 tombstone 又留值」）：按注销处理，宁可少推一次', async () => {
    const store = kvStore()
    store.kv.set(PR_MAP_KV_KEY, {
      deeptutor: { source: 'tombstone', upstream: 'a/b', fork: 'c/d', base: 'dev' }
    })
    const map = createPrMapStore({ store })
    expect(await map.resolve(['deeptutor'])).toMatchObject({ entry: null })
    expect((await map.list()).entries).toEqual([])
  })

  it('配额取舍（与 remove 上方的注释一致）：标记不占名额，物理删才把名额还回来', async () => {
    const store = kvStore()
    const map = createPrMapStore({ store, maxEntries: 3 })
    await map.upsert({ ...GOOD, projectId: 'p1' })
    await map.upsert({ ...GOOD, projectId: 'p2' })
    await map.upsert({ ...GOOD, projectId: 'p3' })
    await expect(map.upsert({ ...GOOD, projectId: 'p4' })).rejects.toThrow(/too_many_entries/)
    // 注销源码默认键 = 多出一个标记，但生效条目仍是 3 条（标记不占名额）。
    const tombstone = await map.remove({ projectId: 'deeptutor' })
    expect(tombstone.entryCount).toBe(3)
    expect(Object.keys(store.kv.get(PR_MAP_KV_KEY))).toHaveLength(4)
    // 注销一条运行期条目 = 物理删 → 名额回来了，死锁解开。
    const removed = await map.remove({ projectId: 'p2' })
    expect(removed).toMatchObject({ tombstoned: false, changed: true, entryCount: 2 })
    const after = await map.upsert({ ...GOOD, projectId: 'p4' })
    expect(after.entryCount).toBe(3)
  })

  it('写满 PR_MAP_ENTRY_MAX 后报错点名「可先注销 N 条」，且注销后立刻能写', async () => {
    const store = kvStore()
    const map = createPrMapStore({ store })
    for (let index = 0; index < PR_MAP_ENTRY_MAX; index += 1) {
      await map.upsert({ ...GOOD, projectId: `p${index}` })
    }
    const error = await map.upsert({ ...GOOD, projectId: 'overflow' }).then(
      () => null,
      (cause) => cause
    )
    expect(error).toBeInstanceOf(PrMapValidationError)
    expect(error.reason).toBe('too_many_entries')
    expect(error.length).toBe(PR_MAP_ENTRY_MAX + 1)
    expect(error.message).toContain(
      `可先用 fleet.prMapDelete 注销这 ${PR_MAP_ENTRY_MAX} 条里的至少 1 条`
    )
    // 报错文案只有枚举与计数，没有映射内容。
    expect(error.message).not.toContain(GOOD.upstream)
    expect(error.message).not.toContain(GOOD.fork)
    await map.remove({ projectId: 'p0' })
    expect((await map.upsert({ ...GOOD, projectId: 'overflow' })).entryCount).toBe(PR_MAP_ENTRY_MAX)
  })
})

/**
 * 真库（node:sqlite）那一段不是形式：映射的价值全在「配一次、重启还在」，而 kv 通道是
 * store 的契约外扩展 —— 双桩里能过，不代表真库的 `kv` 表真的把 JSON 存回去、重开还读得回来。
 */
describe('D45 真库持久化（createFleetStore 的 kv 通道）', () => {
  /** @type {string[]} */
  const dirs = []
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  })

  it('upsert → 重开同一个库文件：运行期覆盖仍在，source 仍是 runtime', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fleet-prmap-'))
    dirs.push(dir)
    const dbPath = join(dir, 'fleet.db')
    const store = await createFleetStore(dbPath)
    const map = createPrMapStore({ store })
    expect(map.canPersist).toBe(true)
    await map.upsert(GOOD)
    await store.close()

    const reopened = await createFleetStore(dbPath)
    const again = createPrMapStore({ store: reopened })
    const resolved = await again.resolve([GOOD.projectId])
    expect(resolved).toMatchObject({
      source: 'runtime',
      entry: { upstream: GOOD.upstream, fork: GOOD.fork, base: GOOD.base }
    })
    const view = await again.list()
    expect(view.runtimeCount).toBe(1)
    expect(view.entries.map((entry) => [entry.projectId, entry.source])).toEqual([
      [GOOD.projectId, 'runtime'],
      ['deeptutor', 'default']
    ])
    // 单键 JSON 就是人工导出面：sqlite3 里一行读得懂、改得动（改坏的部分由读侧复检丢掉）。
    const raw = await reopened.kvGet(PR_MAP_KV_KEY)
    expect(typeof raw).toBe('object')
    expect(Object.keys(raw)).toEqual([GOOD.projectId])
    await reopened.close()
  })

  it('注销标记重开同一个库还在：默认项不会因为重启而复活', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fleet-prmap-tomb-'))
    dirs.push(dir)
    const dbPath = join(dir, 'fleet.db')
    const store = await createFleetStore(dbPath)
    await createPrMapStore({ store }).remove({ projectId: 'deeptutor' })
    await store.close()

    const reopened = await createFleetStore(dbPath)
    const again = createPrMapStore({ store: reopened })
    // 越权面的关键就在这：重启后 resolve 仍然「无映射」，approve 才会落回 pr.skipped。
    expect(await again.resolve(['deeptutor'])).toMatchObject({ entry: null, source: null })
    expect(await again.list()).toMatchObject({ tombstoneCount: 1, runtimeCount: 0 })
    expect((await again.list()).entries).toEqual([])
    await reopened.close()
  })
})

/** F-737 入参键闭集：两面各自只认自己那份清单，清单外的键当场拒，且拒在任何 KV 读写之前。 */
describe('F-737 未知入参键即拒（set 四键 / delete 一键）', () => {
  const grab = (promise) => promise.then(null, (cause) => cause)
  const says = (message, ...needles) => needles.forEach((text) => expect(message).toContain(text))
  const gated = () => kvStore({ throws: '读到一次就说明闸落晚了' })

  it('两面多余键：抛 unknown_keys + 点名未知键 + 回显各自清单；值不回显、零 KV 读写', async () => {
    const store = gated()
    const map = createPrMapStore({ store })
    const up = await grab(map.upsert({ ...GOOD, token: 'ghp_SuperSecretValue42' }))
    const down = await grab(map.remove({ projectId: 'p1', cascade: true }))
    expect([up.field, up.reason, down.reason]).toEqual(['payload', 'unknown_keys', 'unknown_keys'])
    expect(PR_MAP_REJECT_REASONS).toContain(up.reason)
    says(up.message, 'fleet.setPrMap:', '"token"', '只接受 projectId | upstream | fork | base')
    says(down.message, 'fleet.prMapDelete:', '"cascade"', '只接受 projectId')
    expect(up.message).not.toContain('SuperSecretValue42')
    expect([up.message.includes('Secret'), store.sets]).toEqual([false, 0])
  })

  it('多个未知键全部点名，文案与书写顺序无关（字典序、逐字相同）', async () => {
    const map = createPrMapStore({ store: gated() })
    const a = await grab(map.upsert({ ...GOOD, zeta: 1, mid: 2, alpha: 3 }))
    const b = await grab(map.upsert({ ...GOOD, alpha: 3, mid: 2, zeta: 1 }))
    expect(a.message).toBe(b.message)
    says(a.message, '"alpha"、"mid"、"zeta"')
  })

  it('正门没被夹死：四键给全照常写入，单键给全照常注销', async () => {
    const map = createPrMapStore({ store: kvStore() })
    expect((await map.upsert(GOOD)).source).toBe('runtime')
    expect((await map.remove({ projectId: GOOD.projectId })).changed).toBe(true)
  })

  it('次序钉死：缺必需键 / 键形状不合格先报既有 reason，不被 unknown_keys 抢先', async () => {
    const map = createPrMapStore({ store: gated() })
    const flip = { projectId: 'p1', upstream: 'a/b', fork: 'c/d', forkbased: 'x' }
    const miss = await grab(map.upsert(flip))
    const shape = await grab(map.remove({ projectId: 'a..b', cascade: true }))
    expect([miss.field, miss.reason, shape.reason]).toEqual(['base', 'missing', 'dot_dot'])
    expect([miss.message, shape.message].some((text) => text.includes('unknown_keys'))).toBe(false)
  })
})
