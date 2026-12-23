/**
 * §4.5（CodeRabbit 5020688288）：`pr_project_map` 单键 KV 的跨请求原子变更（自 pr-map.mjs 拆出）。
 *
 * `upsert`/`remove` 是「读整表 → 改一条 → 写回整表」的 RMW，worker 对每个请求独立起 handler——
 * 两条并发更新各拿一份旧快照时，后写的那条会把先写的整段盖掉（丢更新，remove 甚至能复活刚写入的映射）。
 * 两条通道，按能力优先：
 *
 * 1. **store 事务通道（首选）**：store 若实现契约外扩展 `mutateKv(key, mutator)`，整段读-改-写
 *    交给它执行。mutator 为同步函数，收到该键当前值，返回 `{ write, result }`——`write` 为
 *    `undefined` 表示本次不改存储；`mutateKv` 的 resolve 值即该 `result`；mutator 抛错则整段
 *    作废、不留半截写。真库（node:sqlite）以 `BEGIN IMMEDIATE` 实现即可跨连接/跨进程串行；
 *    带该通道的 fake store 用串行队列，语义等价。
 * 2. **按 store 实例共享的串行队列（兜底）**：store 只有 kvGet/kvSet（现契约）时，以
 *    **store 对象 + kvKey** 为锁位把 RMW 排队。锁挂在模块级 WeakMap 而不是 createPrMapStore
 *    实例内，所以「多个 pr-map 实例共用同一 store」这种同进程并发（正是 worker 的形态）被完整
 *    覆盖；跨进程竞争只有通道 1 能封死——这也是通道 1 优先的原因，兜底队列不承诺跨进程原子。
 *    失败段被链尾吞掉：任何一次抛错（校验拒 / 读坏 / 写坏）都不许把后续更新卡死（锁不中毒）。
 */
import { PrMapValidationError } from './pr-map-errors.mjs'

/** store 对象 → (kvKey → 链尾 Promise)。链尾永不 reject，前段失败不毒化后段。 */
const kvMutationQueues = new WeakMap()

/** @param {object} store @param {string} key @param {() => Promise<any>} task @returns {Promise<any>} */
function enqueueKvMutation(store, key, task) {
  let tails = kvMutationQueues.get(store)
  if (!tails) {
    tails = new Map()
    kvMutationQueues.set(store, tails)
  }
  const previous = tails.get(key) ?? Promise.resolve()
  // 前段无论成败都放行本段（task 同时挂在 fulfilled/rejected 两支上）。
  const run = previous.then(task, task)
  tails.set(
    key,
    run.then(
      () => undefined,
      () => undefined
    )
  )
  return run
}

/**
 * 跑一次原子变更段。mutateFn 必须同步，收到该键的**原始**值（清洗归调用方闭包），
 * 返回 `{ write, result }`；抛错整段作废。store 侧失败折成闭集里的 `kv_unavailable`
 * 并点名请求面（face）；段内校验错（PrMapValidationError）原样上抛——field/reason 是闭集的一部分。
 * @param {{ mutateKv?: Function, kvGet: Function, kvSet: Function }} store
 * @param {string} key
 * @param {(raw: unknown) => { write?: unknown, result: any }} mutateFn
 * @param {string} face
 * @returns {Promise<any>}
 */
export async function atomicKvMutation(store, key, mutateFn, face) {
  const unavailable = () => new PrMapValidationError('payload', 'kv_unavailable', 0, { face })
  if (typeof store.mutateKv === 'function') {
    try {
      // 契约：mutateKv 的 resolve 值 = mutator 返回里的 result（store 负责持久化 write 段）。
      return await store.mutateKv(key, mutateFn)
    } catch (cause) {
      if (cause instanceof PrMapValidationError) throw cause
      throw unavailable()
    }
  }
  // 兜底队列：段内读失败折成 kv_unavailable（与 runtime() 读坏同形）；kvSet 的失败原样上抛
  // （与既有实现一致，交给请求面统一兜底），但都不得毒化后续段。
  return enqueueKvMutation(store, key, async () => {
    let raw = null
    try {
      raw = await store.kvGet(key)
    } catch {
      throw unavailable()
    }
    const out = mutateFn(raw)
    if (out && out.write !== undefined) await store.kvSet(key, out.write)
    return out && out.result
  })
}
