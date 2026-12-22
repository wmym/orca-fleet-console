// F-740 §3：拒绝面**自己那一层**的回归——构造闸、断环后的依赖方向、再导出的同一性。
// 分工要读清楚别挤：pr-map.test.mjs 测校验器本身，pr-map-faces.test.mjs 测面板拿到的读数与审计，
// 这里只钉「错误对象能不能被造出来」这一件事。摘掉 `face` 默认值之前，漏传会被兜成
// PR_MAP_SET_REQUEST 的假正确，而 main.mjs 的 `cause.face ?? null` 又把 null 洗成合法值——
// 所以执法点必须在构造函数里，且必须是 TypeError（不是 PrMapValidationError，否则 main.mjs
// 那个 instanceof 会把它当成一次正常业务拒绝写进审计）。

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { createInMemoryFleetStore } from '../main.mjs'
import {
  PR_MAP_DELETE_KEYS,
  PR_MAP_DELETE_REQUEST,
  PR_MAP_ENTRY_MAX,
  PR_MAP_SET_KEYS,
  PR_MAP_SET_REQUEST,
  PrMapValidationError,
  createPrMapStore,
  validatePrMapInput
} from './pr-map.mjs'
import * as prMapModule from './pr-map.mjs'
import * as errorsModule from './pr-map-errors.mjs'
import * as keysModule from './pr-map-keys.mjs'

const GOOD = { projectId: 'p1', upstream: 'a/b', fork: 'c/d', base: 'dev' }

/** 最小 KV 替身；`throws` 造的是「kv 通道在但读坏了」那条 kv_unavailable（与缺通道是两件事）。 */
function kvStore({ throws = null } = {}) {
  const kv = new Map()
  return {
    async kvGet(key) {
      if (throws) throw new Error(throws)
      return kv.has(key) ? kv.get(key) : null
    },
    async kvSet(key, value) {
      kv.set(key, value)
    }
  }
}

/** 拿被拒的那个错误对象本身（不是消息）——face 只挂在实例上，审计键集靠它。 */
const rejection = (promise) =>
  promise.then(
    () => null,
    (cause) => cause
  )
const writable = () => createPrMapStore({ store: kvStore() })
/** 生产兜底 store：没有 kvGet/kvSet，`canPersist` 为假，正是 kv_unavailable 那条路。 */
const storeWithoutKv = () => createPrMapStore({ store: createInMemoryFleetStore() })

describe('F-740 §2.2 构造闸：face 必填且只能落在两个面名之内', () => {
  it('漏传 face / 传闭集外的面名 → 当场 TypeError，而不是造出一个 face 兜底的假对象', () => {
    const withoutFace = () => new PrMapValidationError('payload', 'kv_unavailable', 0)
    const withEmptyOptions = () => new PrMapValidationError('payload', 'kv_unavailable', 0, {})
    const withUndefinedFace = () =>
      new PrMapValidationError('payload', 'kv_unavailable', 0, { face: undefined })
    const withEvilFace = () =>
      new PrMapValidationError('payload', 'kv_unavailable', 0, { face: 'fleet.evil' })
    for (const build of [withoutFace, withEmptyOptions, withUndefinedFace, withEvilFace]) {
      expect(build).toThrow(TypeError)
    }
    // 闸必须是 TypeError：它不许被 main.mjs 的 `instanceof PrMapValidationError` 认成一次正常业务拒绝。
    let caught = null
    try {
      withoutFace()
    } catch (cause) {
      caught = cause
    }
    expect(caught).toBeInstanceOf(TypeError)
    expect(caught).not.toBeInstanceOf(PrMapValidationError)
  })

  it('两个合法面名照旧造得出来，face 挂在实例上供审计落库（键集仍是 field/reason/length/face）', () => {
    expect(PR_MAP_SET_REQUEST).toBe('fleet.setPrMap')
    expect(PR_MAP_DELETE_REQUEST).toBe('fleet.prMapDelete')
    const error = new PrMapValidationError('payload', 'kv_unavailable', 0, {
      face: PR_MAP_SET_REQUEST
    })
    expect([error.field, error.reason, error.length, error.face]).toEqual([
      'payload',
      'kv_unavailable',
      0,
      PR_MAP_SET_REQUEST
    ])
    const removed = new PrMapValidationError('payload', 'bad_payload', 0, {
      face: PR_MAP_DELETE_REQUEST
    })
    expect(removed.face).toBe(PR_MAP_DELETE_REQUEST)
  })
})

describe('F-740 §2.2 九个 throw 站点：默认值摘掉后每一处都自己写明 face', () => {
  it('写入口五处（形状拒绝 / 未知键 / 无 kv 通道 / kv 读坏 / 写满名额）全是 fleet.setPrMap', async () => {
    const full = writable()
    for (let index = 0; index < PR_MAP_ENTRY_MAX; index += 1) {
      await full.upsert({ ...GOOD, projectId: `p${index}` })
    }
    const cases = [
      ['形状拒绝', 'shell_meta', () => writable().upsert({ ...GOOD, upstream: 'a/b;$(id)' })],
      ['未知键', 'unknown_keys', () => writable().upsert({ ...GOOD, force: true })],
      ['无 kv 通道', 'kv_unavailable', () => storeWithoutKv().upsert(GOOD)],
      [
        'kv 读坏',
        'kv_unavailable',
        () => createPrMapStore({ store: kvStore({ throws: 'boom' }) }).upsert(GOOD)
      ],
      ['写满名额', 'too_many_entries', () => full.upsert({ ...GOOD, projectId: 'overflow' })]
    ]
    for (const [name, reason, run] of cases) {
      const error = await rejection(run())
      expect(error, name).toBeInstanceOf(PrMapValidationError)
      expect(error.reason, name).toBe(reason)
      expect(error.face, name).toBe(PR_MAP_SET_REQUEST)
    }
  })

  it('注销面四处（非对象 / 键形状 / 无 kv 通道 / kv 读坏）加共用的未知键闸全是 fleet.prMapDelete', async () => {
    const brokenKv = createPrMapStore({ store: kvStore({ throws: 'boom' }) })
    const cases = [
      ['非对象入参', 'bad_payload', () => writable().remove(42)],
      ['键形状不合格', 'shell_meta', () => writable().remove({ projectId: 'a/b;$(id)' })],
      ['未知键', 'unknown_keys', () => writable().remove({ projectId: 'p1', cascade: true })],
      ['无 kv 通道', 'kv_unavailable', () => storeWithoutKv().remove({ projectId: 'p1' })],
      ['kv 读坏', 'kv_unavailable', () => brokenKv.remove({ projectId: 'p1' })]
    ]
    for (const [name, reason, run] of cases) {
      const error = await rejection(run())
      expect(error, name).toBeInstanceOf(PrMapValidationError)
      expect(error.reason, name).toBe(reason)
      expect(error.face, name).toBe(PR_MAP_DELETE_REQUEST)
    }
  })
})

describe('F-740 §2.1 依赖方向与再导出：环断在源码里，不是藏起来', () => {
  it('pr-map-errors.mjs 不再引用 ./pr-map.mjs，也没有拿动态 import 绕静态分析', () => {
    const errorsSource = readFileSync(new URL('./pr-map-errors.mjs', import.meta.url), 'utf8')
    const keysSource = readFileSync(new URL('./pr-map-keys.mjs', import.meta.url), 'utf8')
    expect(errorsSource).not.toContain("from './pr-map.mjs'")
    expect(errorsSource).not.toMatch(/\bimport\s*\(/)
    // 叶子必须真的是叶子：它只认 shared 契约，认 pr-map 侧任何模块就又是环。
    expect(keysSource).not.toContain("from './pr-map.mjs'")
    expect(keysSource).not.toContain("from './pr-map-errors.mjs'")
    expect(keysSource).toContain("from '../../shared/fleet-protocol.mjs'")
  })

  it('再导出出去的名字仍是同一个符号（搬完变成两份对象，派生断言就白钉了）', () => {
    expect(prMapModule.PrMapValidationError).toBe(errorsModule.PrMapValidationError)
    expect(prMapModule.REASON_TEXTS).toBe(errorsModule.REASON_TEXTS)
    expect(prMapModule.FIELD_LABELS).toBe(errorsModule.FIELD_LABELS)
    expect(prMapModule.SHAPE_REASONS).toBe(errorsModule.SHAPE_REASONS)
    expect(prMapModule.PR_MAP_SET_KEYS).toBe(keysModule.PR_MAP_SET_KEYS)
    expect(prMapModule.PR_MAP_DELETE_KEYS).toBe(keysModule.PR_MAP_DELETE_KEYS)
    expect(prMapModule.PR_MAP_SET_REQUEST).toBe(keysModule.PR_MAP_SET_REQUEST)
    expect(prMapModule.PR_MAP_DELETE_REQUEST).toBe(keysModule.PR_MAP_DELETE_REQUEST)
  })

  it('清单与规格表一一对应：PR_MAP_SET_KEYS 加一个键而 pr-map 漏配校验器，本文件当场红', () => {
    expect(validatePrMapInput({ ...GOOD })).toMatchObject({ ok: true })
    for (const field of PR_MAP_SET_KEYS) {
      const missing = { ...GOOD }
      delete missing[field]
      expect(validatePrMapInput(missing), field).toMatchObject({
        ok: false,
        field,
        reason: 'missing'
      })
    }
  })

  it('bad_payload 的花括号文案逐字等于两份清单拼出的串（两面只差面名前缀）', async () => {
    const text =
      `入参必须是对象（写入口 { ${PR_MAP_SET_KEYS.join(', ')} }，` +
      `注销面 { ${PR_MAP_DELETE_KEYS.join(', ')} }）`
    const set = await rejection(writable().upsert(undefined))
    const del = await rejection(writable().remove(42))
    expect(set.message).toBe(`${PR_MAP_SET_REQUEST}: ${text}（bad_payload）`)
    expect(del.message).toBe(`${PR_MAP_DELETE_REQUEST}: ${text}（bad_payload）`)
  })
})
