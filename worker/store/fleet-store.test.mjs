/**
 * fleet-store 回归测试。用 os.tmpdir 临时目录里的真实 db 文件（每个用例独立目录，测后清理），
 * 并用两个 store 实例指向同一文件模拟跨进程。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { createFleetStore, eventSourceOf } from './fleet-store.mjs'
import { createFleetScheduler } from '../scheduler/fleet-scheduler.mjs'
// D66 对照：让真库同时喂 observer 与调度门限，两边数字必须一致。
import { createObserver } from '../observer/observer.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** @type {string[]} */
let tmpDirs = []
/** @type {any[]} */
let stores = []

/** 建临时目录 + store（已 open），返回 { store, path }。 */
async function makeStore(label = 't') {
  const dir = await mkdtemp(join(tmpdir(), `fleet-store-${label}-`))
  tmpDirs.push(dir)
  const path = join(dir, 'fleet.db')
  const store = await createFleetStore(path)
  stores.push(store)
  await store.open()
  return { store, path }
}

/** 注册一个已存在的 store，让 afterEach 统一关闭。 */
function trackStore(store) {
  stores.push(store)
  return store
}

/** 建任务并审批入队（pending_approval → queued）。 */
async function makeQueued(store, projectId, title) {
  const t = await store.createTask({
    title,
    prompt: `prompt:${title}`,
    projectId,
    idempotencyKey: `${projectId}:${title}`
  })
  await store.transitionTask(t.id, 'queued', { actor: 'test' })
  return t
}

afterEach(async () => {
  await Promise.all(
    stores.splice(0).map(async (s) => {
      try {
        await s.close()
      } catch {
        /* 已关闭 */
      }
    })
  )
  const dirs = tmpDirs.splice(0)
  for (const dir of dirs) {
    // Windows 上句柄释放可能略晚于 close，重试几次再放弃。
    for (let attempt = 1; ; attempt++) {
      try {
        await rm(dir, { recursive: true, force: true })
        break
      } catch (err) {
        if (attempt >= 5) throw err
        await sleep(50)
      }
    }
  }
})

describe('迁移与 schema', () => {
  it('open 幂等：同一文件多次 open、第二实例重跑迁移不炸；表齐全、kv 有 schema_version、数据保留', async () => {
    const { store, path } = await makeStore('mig')
    expect(store.SCHEMA_VERSION).toBe(6)

    await expect(store.open()).resolves.toBeUndefined() // 同实例二次 open
    const other = trackStore(await createFleetStore(path))
    await expect(other.open()).resolves.toBeUndefined() // 另一个连接重跑迁移
    expect(other.SCHEMA_VERSION).toBe(6)

    const raw = new DatabaseSync(path)
    try {
      const tables = raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => r.name)
      for (const name of ['tasks', 'runs', 'events', 'interventions', 'audit', 'kv']) {
        expect(tables).toContain(name)
      }
      const ver = raw.prepare("SELECT value FROM kv WHERE key = 'schema_version'").get()
      expect(JSON.parse(ver.value)).toBe(6)
      const appliedCount = raw.prepare('SELECT COUNT(*) AS n FROM _fleet_migrations').get().n
      expect(Number(appliedCount)).toBe(6)
      // v2 扩展列存在（worktree_path / pr_url / diff_stat）；v3 拆单列（parent_task_id / depends_on）
      const columns = raw
        .prepare('PRAGMA table_info(tasks)')
        .all()
        .map((c) => c.name)
      for (const name of ['worktree_path', 'pr_url', 'diff_stat', 'parent_task_id', 'depends_on']) {
        expect(columns).toContain(name)
      }
      // v4：runs 的消耗列（基线 + 差值）
      for (const name of ['base_turns', 'base_tokens', 'turns', 'tokens']) {
        expect(
          raw
            .prepare('PRAGMA table_info(runs)')
            .all()
            .map((c) => c.name)
        ).toContain(name)
      }
      // v5：events 的 run 归属列（F-601 事件可按 run 查询）
      expect(
        raw
          .prepare('PRAGMA table_info(events)')
          .all()
          .map((c) => c.name)
      ).toContain('run_id')
      // v6（D83）：events 的入账幂等键 + runs 的本轮已入账高水位
      expect(
        raw
          .prepare('PRAGMA table_info(events)')
          .all()
          .map((c) => c.name)
      ).toContain('dedup_key')
      for (const name of ['charged_turns', 'charged_tokens']) {
        expect(
          raw
            .prepare('PRAGMA table_info(runs)')
            .all()
            .map((c) => c.name)
        ).toContain(name)
      }
    } finally {
      raw.close()
    }

    const t = await store.createTask({ title: 'after-reopen', prompt: 'p' })
    expect(t.id).toBe('T-1')
  })

  it('v1 旧库（无 v2~v5 列）一路迁移到 v5：存量行数据保留、新列为 NULL', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fleet-store-v1upgrade-'))
    tmpDirs.push(dir)
    const path = join(dir, 'fleet.db')
    // 手工搭一个 v1 库（旧 schema + 旧行），再让当前实现 open 迁移。
    const legacy = new DatabaseSync(path)
    legacy.exec(`
      CREATE TABLE _fleet_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT UNIQUE, title TEXT NOT NULL,
        prompt TEXT NOT NULL, project_id TEXT NOT NULL, status TEXT NOT NULL, agent_kind TEXT NOT NULL,
        base TEXT, branch TEXT, worktree_name TEXT, idempotency_key TEXT UNIQUE,
        timeout_sec INTEGER, max_turns INTEGER, budget_usd REAL, resumed_count INTEGER NOT NULL DEFAULT 0,
        turns_total INTEGER, tokens_total INTEGER, started_at TEXT, finished_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT, at TEXT NOT NULL);
      INSERT INTO _fleet_migrations (version, applied_at) VALUES (1, '2026-01-01T00:00:00Z');
      INSERT INTO tasks (task_id, title, prompt, project_id, status, agent_kind, base, branch, worktree_name, created_at, updated_at)
        VALUES ('T-1', '旧任务', 'p', 'P1', 'running', 'qoder', 'main', 'agent/T-1', 'agent-T-1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    `)
    legacy.close()

    const store = trackStore(await createFleetStore(path))
    await store.open()
    const row = await store.getTask('T-1')
    expect(row.status).toBe('running') // 存量数据保留
    expect(row.branch).toBe('agent/T-1')
    expect(row.worktreeName).toBe('agent-T-1')
    expect(row.worktreePath).toBeNull() // v2 新列
    expect(row.prUrl).toBeNull()
    expect(row.diffStat).toBeNull()
  })

  it(':memory: 也能用', async () => {
    const store = trackStore(await createFleetStore(':memory:'))
    await store.open()
    const t = await store.createTask({ title: 'mem', prompt: 'p' })
    expect(t.id).toBe('T-1')
    expect((await store.getTask('T-1')).title).toBe('mem')
  })
})

describe('createTask / idempotencyKey', () => {
  it('同 key 去重：返回已存在任务、不产生副作用（不涨计数、不写 events）', async () => {
    const { store } = await makeStore('idem')
    const a = await store.createTask({
      title: 't1',
      prompt: 'p1',
      projectId: 'P1',
      idempotencyKey: 'k1'
    })
    expect(a.status).toBe('pending_approval')

    const b = await store.createTask({
      title: '改过的标题',
      prompt: 'different',
      projectId: 'P2',
      idempotencyKey: 'k1'
    })
    expect(b.id).toBe(a.id)
    expect(b.title).toBe('t1') // 返回的是已存在任务，不是新参数
    expect(b.projectId).toBe('P1')

    const all = await store.listTasks()
    expect(all).toHaveLength(1)

    // 去重不消耗 id 计数：下一个新任务紧挨着 a
    const c = await store.createTask({ title: 't2', prompt: 'p', idempotencyKey: 'k2' })
    expect(c.id).toBe('T-2')

    // 无 key 不去重
    const d1 = await store.createTask({ title: 'x', prompt: 'p' })
    const d2 = await store.createTask({ title: 'x', prompt: 'p' })
    expect(d1.id).not.toBe(d2.id)

    expect(await store.listEvents(a.id)).toEqual([])
  })

  it('createTask 默认值与初始状态', async () => {
    const { store } = await makeStore('defaults')
    const t = await store.createTask({ title: 't', prompt: 'p' })
    expect(t.status).toBe('pending_approval')
    expect(t.agentKind).toBe('claude-code')
    expect(t.projectId).toBe('default')
    expect(t.timeoutSec).toBe(1800) // 契约注：护栏默认 1800
    expect(t.maxTurns).toBeNull()
    expect(t.budgetUsd).toBeNull()
    expect(t.resumedCount).toBe(0)
    expect(t.startedAt).toBeNull()
    expect(t.finishedAt).toBeNull()
    expect(Number.isNaN(Date.parse(t.createdAt))).toBe(false)
    expect(t.updatedAt).toBe(t.createdAt)

    await expect(store.createTask({ title: '', prompt: 'p' })).rejects.toThrow(TypeError)
    await expect(store.createTask({ title: 't', prompt: '' })).rejects.toThrow(TypeError)
  })
})

describe('createTask base 兜底闸（第二道，主校验在 fleet.createTask 入口）', () => {
  it('合法 base 原样落库；缺省/null 归一为 null', async () => {
    const { store } = await makeStore('base-ok')
    const legal = [
      'main',
      '661efe8b9a6f1224ac54d5918c2823d24d65cb48',
      'release/1.2',
      'HEAD',
      'main~1',
      'HEAD^2'
    ]
    for (const base of legal) {
      const t = await store.createTask({ title: `t-${base}`, prompt: 'p', base })
      expect((await store.getTask(t.id)).base).toBe(base)
    }
    const omitted = await store.createTask({ title: 'omitted', prompt: 'p' })
    expect(omitted.base).toBeNull()
    const nulled = await store.createTask({ title: 'nulled', prompt: 'p', base: null })
    expect(nulled.base).toBeNull()
  })

  it('非法 base 逐条拒绝，且不留半条记录：零行、不消耗 task_id、无 run 记录', async () => {
    const { store } = await makeStore('base-bad')
    const illegal = [
      '../../etc/passwd',
      '-b',
      'main base',
      'main\n',
      'ma..in',
      '',
      'x'.repeat(2000),
      'ref\'"; DROP',
      'v1.0:bad',
      'HEAD@{u}',
      'main^{commit}',
      'a\\b'
    ]
    for (const base of illegal) {
      await expect(store.createTask({ title: 't', prompt: 'p', base })).rejects.toThrow(/base/)
    }
    await expect(store.createTask({ title: 't', prompt: 'p', base: 42 })).rejects.toThrow(TypeError)
    expect(await store.listTasks()).toHaveLength(0)
    // 不消耗 rowid 序列：首个成功任务必须是 T-1（半条 INSERT 残留会让它变 T-13）。
    const ok = await store.createTask({ title: 'ok', prompt: 'p', base: 'main' })
    expect(ok.id).toBe('T-1')
    expect((await store.listRuns?.(ok.id)) ?? []).toHaveLength(0)
    expect(await store.listEvents(ok.id)).toEqual([])
  })
})

describe('transitionTask', () => {
  it('非法迁移抛错（消息含 from→to）、状态不变、不写 events', async () => {
    const { store } = await makeStore('illegal')
    const t = await store.createTask({ title: 't', prompt: 'p' }) // pending_approval

    await expect(store.transitionTask(t.id, 'running')).rejects.toThrow(/pending_approval→running/)
    await expect(store.transitionTask(t.id, 'done')).rejects.toThrow(/pending_approval→done/)
    await expect(store.transitionTask('T-999', 'queued')).rejects.toThrow(/T-999/)

    expect((await store.getTask(t.id)).status).toBe('pending_approval')
    expect(await store.listEvents(t.id)).toEqual([])
  })

  it('合法迁移更新状态并在同事务落 transition 事件', async () => {
    const { store } = await makeStore('legal')
    const t = await store.createTask({ title: 't', prompt: 'p' })
    const u = await store.transitionTask(t.id, 'queued', {
      reason: 'approved',
      actor: 'user-1',
      detail: { note: 'ok' }
    })
    expect(u.status).toBe('queued')
    expect(u.updatedAt >= u.createdAt).toBe(true)

    const evs = await store.listEvents(t.id)
    expect(evs).toHaveLength(1)
    const ev = evs[0]
    expect(ev.kind).toBe('transition')
    expect(ev.taskId).toBe(t.id)
    expect(ev.payload).toMatchObject({
      from: 'pending_approval',
      to: 'queued',
      reason: 'approved',
      actor: 'user-1'
    })
    expect(ev.payload.detail).toEqual({ note: 'ok' })
    expect(Number.isNaN(Date.parse(ev.at))).toBe(false)
  })

  it('startedAt/finishedAt 生命周期：入 running 记开始、入 done 记结束、回 queued 重置', async () => {
    const { store } = await makeStore('lifecycle')
    const t = await makeQueued(store, 'P1', 'lc')
    expect(t.startedAt).toBeNull()

    const r = await store.transitionTask(t.id, 'running')
    expect(r.startedAt).not.toBeNull()

    const w = await store.transitionTask(t.id, 'wait_review')
    expect(w.startedAt).not.toBeNull()
    expect(w.finishedAt).toBeNull()

    const f = await store.transitionTask(t.id, 'failed', { reason: 'boom' })
    expect(f.finishedAt).not.toBeNull()

    const q = await store.transitionTask(t.id, 'queued') // failed → queued：失败复用通道
    expect(q.startedAt).toBeNull()
    expect(q.finishedAt).toBeNull()
    expect(q.status).toBe('queued')
  })
})

describe('claimNextQueued', () => {
  it('原子领取：只领 queued、按最老优先、达 projectLimit 返回 null、done 释放名额后可继续领', async () => {
    const { store } = await makeStore('claim-project')
    const ids = []
    for (let i = 1; i <= 3; i++) ids.push((await makeQueued(store, 'P1', `task-${i}`)).id)

    expect((await store.countActive('P1')).active).toBe(3)

    const c1 = await store.claimNextQueued({ projectLimit: 2, globalLimit: 5 })
    expect(c1.id).toBe(ids[0])
    expect(c1.status).toBe('running')
    expect(c1.startedAt).not.toBeNull()

    const c2 = await store.claimNextQueued({ projectLimit: 2, globalLimit: 5 })
    expect(c2.id).toBe(ids[1])

    // 名额占满（2 running），第三个留在队列
    expect(await store.claimNextQueued({ projectLimit: 2, globalLimit: 5 })).toBeNull()
    expect((await store.getTask(ids[2])).status).toBe('queued')

    // done 释放名额（wait_review 仍占用）
    await store.transitionTask(c1.id, 'wait_review')
    expect(await store.claimNextQueued({ projectLimit: 2, globalLimit: 5 })).toBeNull()
    await store.transitionTask(c1.id, 'done')
    const c3 = await store.claimNextQueued({ projectLimit: 2, globalLimit: 5 })
    expect(c3.id).toBe(ids[2])
  })

  it('跨项目：某项目占满名额时跳过它领下一个项目的最老任务', async () => {
    const { store } = await makeStore('claim-skip')
    const p1a = await makeQueued(store, 'P1', 'p1-a')
    const p2a = await makeQueued(store, 'P2', 'p2-a')
    const p1b = await makeQueued(store, 'P1', 'p1-b')

    const c1 = await store.claimNextQueued({ projectLimit: 1, globalLimit: 5 })
    expect(c1.id).toBe(p1a.id) // P1 最老

    const c2 = await store.claimNextQueued({ projectLimit: 1, globalLimit: 5 })
    expect(c2.id).toBe(p2a.id) // P1 已满 → 跳到 P2

    expect(await store.claimNextQueued({ projectLimit: 1, globalLimit: 5 })).toBeNull() // 两个项目都满
    expect((await store.getTask(p1b.id)).status).toBe('queued')
  })

  it('达 globalLimit 后返回 null（跨项目合计）', async () => {
    const { store } = await makeStore('claim-global')
    const p1a = await makeQueued(store, 'P1', 'g-a')
    const p2a = await makeQueued(store, 'P2', 'g-b')
    const p1b = await makeQueued(store, 'P1', 'g-c')

    expect((await store.claimNextQueued({ projectLimit: 5, globalLimit: 2 })).id).toBe(p1a.id)
    expect((await store.claimNextQueued({ projectLimit: 5, globalLimit: 2 })).id).toBe(p2a.id)
    expect(await store.claimNextQueued({ projectLimit: 5, globalLimit: 2 })).toBeNull()
    // countActive 按 ACTIVE_STATUSES 全量（含 queued）：2 running + 1 queued = 3
    expect((await store.countActive()).active).toBe(3)
    expect((await store.countActive('P1')).active).toBe(2)

    await store.transitionTask(p1a.id, 'failed', { reason: 'boom' })
    expect((await store.claimNextQueued({ projectLimit: 5, globalLimit: 2 })).id).toBe(p1b.id)
  })

  it('非 queued 状态不领取；队列空返回 null；limits 非法抛 TypeError', async () => {
    const { store } = await makeStore('claim-edge')
    expect(await store.claimNextQueued({ projectLimit: 2, globalLimit: 2 })).toBeNull()

    await store.createTask({ title: 'pending', prompt: 'p' }) // 停在 pending_approval
    expect(await store.claimNextQueued({ projectLimit: 2, globalLimit: 2 })).toBeNull()

    await expect(store.claimNextQueued({ projectLimit: -1, globalLimit: 2 })).rejects.toThrow(
      TypeError
    )
    await expect(store.claimNextQueued({ projectLimit: 1 })).rejects.toThrow(TypeError)
  })

  it('两个 store 实例指向同一 db 文件（模拟跨进程）：连发 claim 互不重复、达限后 null', async () => {
    const { store: a, path } = await makeStore('claim-cross')
    const b = trackStore(await createFleetStore(path))
    await b.open()

    const ids = []
    for (let i = 1; i <= 4; i++) ids.push((await makeQueued(a, 'P1', `cross-${i}`)).id)

    // 连发（在单线程内 Promise.all 也会按序落库，但 b 读到的是 a 已提交的状态）
    const [c1, c2] = await Promise.all([
      a.claimNextQueued({ projectLimit: 2, globalLimit: 10 }),
      b.claimNextQueued({ projectLimit: 2, globalLimit: 10 })
    ])
    const got = [c1 && c1.id, c2 && c2.id]
    expect(new Set(got).size).toBe(2) // 不重复
    expect(got).toEqual([ids[0], ids[1]])

    // b 能看到 a 的领取结果
    expect((await b.getTask(ids[0])).status).toBe('running')

    // 两个实例各自再领都超限
    expect(await a.claimNextQueued({ projectLimit: 2, globalLimit: 10 })).toBeNull()
    expect(await b.claimNextQueued({ projectLimit: 2, globalLimit: 10 })).toBeNull()

    // 释放名额后 b 继续领到第三个
    await a.transitionTask(ids[0], 'wait_review')
    await a.transitionTask(ids[0], 'done')
    const c3 = await b.claimNextQueued({ projectLimit: 2, globalLimit: 10 })
    expect(c3.id).toBe(ids[2])
  })
})

describe('用量与续跑计数', () => {
  it('updateUsage 累计语义：null/缺省字段不清零', async () => {
    const { store } = await makeStore('usage')
    const t = await store.createTask({ title: 't', prompt: 'p' })

    await store.updateUsage(t.id, { turns: 5 })
    expect(await store.getUsage(t.id)).toEqual({ turns: 5, tokens: null })

    await store.updateUsage(t.id, { turns: null, tokens: 120 })
    expect(await store.getUsage(t.id)).toEqual({ turns: 5, tokens: 120 }) // turns 没被清零

    await store.updateUsage(t.id, { turns: 3 })
    expect(await store.getUsage(t.id)).toEqual({ turns: 8, tokens: 120 })

    await store.updateUsage(t.id, {})
    await store.updateUsage(t.id, { turns: null, tokens: null })
    expect(await store.getUsage(t.id)).toEqual({ turns: 8, tokens: 120 })

    await expect(store.updateUsage('T-999', { turns: 1 })).rejects.toThrow(/T-999/)
    await expect(store.updateUsage(t.id, { turns: 'many' })).rejects.toThrow(TypeError)
  })

  it('bumpResumedCount 自增并返回新值', async () => {
    const { store } = await makeStore('resume')
    const t = await store.createTask({ title: 't', prompt: 'p' })
    expect((await store.getTask(t.id)).resumedCount).toBe(0)
    expect(await store.bumpResumedCount(t.id)).toBe(1)
    expect(await store.bumpResumedCount(t.id)).toBe(2)
    expect((await store.getTask(t.id)).resumedCount).toBe(2)
    await expect(store.bumpResumedCount('T-999')).rejects.toThrow(/T-999/)
  })
})

describe('listTasks', () => {
  // fake timers 固定时钟： updatedAt 排序断言不依赖真实墙钟（墙钟回拨/精度抖动会造成偶发漂移）。
  it('按 projectId / status 过滤，按 updatedAt 倒序', async () => {
    const { store } = await makeStore('list')
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
      const t1 = await store.createTask({ title: 'a', prompt: 'p', projectId: 'P1' })
      vi.setSystemTime(new Date('2026-01-01T00:00:10Z'))
      const t2 = await store.createTask({ title: 'b', prompt: 'p', projectId: 'P2' })
      vi.setSystemTime(new Date('2026-01-01T00:00:20Z'))
      const t3 = await store.createTask({ title: 'c', prompt: 'p', projectId: 'P1' })

      expect((await store.listTasks()).map((x) => x.id)).toEqual([t3.id, t2.id, t1.id])
      expect((await store.listTasks({ projectId: 'P1' })).map((x) => x.id)).toEqual([t3.id, t1.id])
      expect(await store.listTasks({ projectId: 'nope' })).toEqual([])

      vi.setSystemTime(new Date('2026-01-01T00:00:30Z'))
      await store.transitionTask(t1.id, 'queued') // t1 的 updatedAt 被刷新 → 排最前
      expect((await store.listTasks()).map((x) => x.id)[0]).toBe(t1.id)

      expect((await store.listTasks({ status: 'queued' })).map((x) => x.id)).toEqual([t1.id])
      expect((await store.listTasks({ status: ['queued', 'pending_approval'] })).length).toBe(3)
      expect(
        (await store.listTasks({ projectId: 'P1', status: 'pending_approval' })).map((x) => x.id)
      ).toEqual([t3.id])
      expect(await store.listTasks({ status: [] })).toEqual([])

      await expect(store.listTasks({ status: 'bogus' })).rejects.toThrow(TypeError)
    } finally {
      vi.useRealTimers()
    }
  })

  it('getTask 未命中返回 null', async () => {
    const { store } = await makeStore('get')
    expect(await store.getTask('T-999')).toBeNull()
  })
})

describe('events / interventions / audit', () => {
  it('appendEvent/listEvents：时间线按时间正序、payload 往返', async () => {
    const { store } = await makeStore('events')
    const t = await store.createTask({ title: 't', prompt: 'p' })

    const e1 = await store.appendEvent(t.id, 'launched', { runId: 'r-1' })
    expect(e1.id).toBeGreaterThan(0)
    await sleep(6)
    await store.appendEvent(t.id, 'output', { text: 'hi' })
    await sleep(6)
    await store.appendEvent(t.id, 'timeout', null)

    const evs = await store.listEvents(t.id)
    expect(evs.map((e) => e.kind)).toEqual(['launched', 'output', 'timeout'])
    expect(evs[0].payload).toEqual({ runId: 'r-1' })
    expect(evs[2].payload).toBeNull()

    await expect(store.appendEvent('T-999', 'output')).rejects.toThrow(/T-999/)
  })

  it('appendEvent 的 opts.source 落进 payload.source：四类各一条，写回与读回一致', async () => {
    const { store } = await makeStore('events-source')
    const t = await store.createTask({ title: 't', prompt: 'p' })

    const sources = ['scheduler', 'host', 'user', 'agent']
    for (const source of sources) {
      const written = await store.appendEvent(t.id, `evt_${source}`, { seq: source }, { source })
      expect(written.payload).toEqual({ seq: source, source })
    }

    const evs = await store.listEvents(t.id)
    expect(evs.map((e) => e.payload.source)).toEqual(sources)
    expect(evs.map(eventSourceOf)).toEqual(sources)
  })

  it('四类之外的 source 写入即拒绝（不让脏值落库）', async () => {
    const { store } = await makeStore('events-badsource')
    const t = await store.createTask({ title: 't', prompt: 'p' })
    await expect(store.appendEvent(t.id, 'x', {}, { source: 'robot' })).rejects.toThrow(
      /opts\.source/
    )
  })

  it('老事件没有 source：listEvents 读取不抛错，来源视为未知', async () => {
    const { store, path } = await makeStore('events-legacy')
    const t = await store.createTask({ title: 't', prompt: 'p' })
    // 直接写一行旧形状事件（payload 无 source），模拟本功能上线前的库。
    const raw = new DatabaseSync(path)
    try {
      raw
        .prepare('INSERT INTO events (task_id, kind, payload, at) VALUES (?, ?, ?, ?)')
        .run(t.id, 'launched', JSON.stringify({ runId: 'run-old' }), new Date().toISOString())
    } finally {
      raw.close()
    }

    const [legacy] = await store.listEvents(t.id)
    expect(legacy.payload).toEqual({ runId: 'run-old' })
    expect(eventSourceOf(legacy)).toBe('unknown')
    // 脏值也按未知处理，不抛错。
    expect(eventSourceOf({ payload: { source: 'bogus' } })).toBe('unknown')
    expect(eventSourceOf(null)).toBe('unknown')
  })

  it('调度器写入点：launched 带 scheduler、无头产出带 agent（真库往返）', async () => {
    const { store } = await makeStore('events-scheduler')
    const t = await store.createTask({
      title: 't',
      prompt: 'p',
      idempotencyKey: 'source-scheduler'
    })
    await store.transitionTask(t.id, 'queued', { actor: 'test' })

    const runner = {
      pollEvents: async () => [{ taskId: t.id, events: [{ kind: 'assistant', text: 'working' }] }],
      launch: async () => ({ runId: 'ws-1', paneKey: 'pane-1' })
    }
    const scheduler = createFleetScheduler({ store, runner })
    try {
      await scheduler.tick()
    } finally {
      scheduler.dispose()
    }

    const events = await store.listEvents(t.id)
    expect(events.find((e) => e.kind === 'launched')?.payload.source).toBe('scheduler')
    expect(events.find((e) => e.kind === 'headless_output')?.payload.source).toBe('agent')
  })

  it('recordIntervention / appendAudit 落库（audit 无更新路径）', async () => {
    const { store, path } = await makeStore('audit')
    const t = await store.createTask({ title: 't', prompt: 'p' })

    const iv = await store.recordIntervention(t.id, 'approve', { note: 'lgtm' })
    expect(iv.taskId).toBe(t.id)
    expect(iv.detail).toEqual({ note: 'lgtm' })
    await expect(store.recordIntervention('T-999', 'approve')).rejects.toThrow(/T-999/)

    await store.appendAudit('dispatch', { taskId: t.id })
    await store.appendAudit('guard-close', { taskId: t.id, reason: 'timeout' })

    const raw = new DatabaseSync(path)
    try {
      const ivRow = raw.prepare('SELECT task_id, kind, detail FROM interventions').all()
      expect(ivRow).toHaveLength(1)
      expect(JSON.parse(ivRow[0].detail)).toEqual({ note: 'lgtm' })
      const auditRows = raw.prepare('SELECT kind, detail FROM audit ORDER BY id').all()
      expect(auditRows.map((r) => r.kind)).toEqual(['dispatch', 'guard-close'])
    } finally {
      raw.close()
    }
  })
})

describe('setTaskWorktree / setTaskReview（v2 扩展列）', () => {
  it('setTaskWorktree：branch/worktreeName/worktreePath 落库；undefined 保持不变、null 清空；未知任务抛错', async () => {
    const { store } = await makeStore('worktree')
    const t = await store.createTask({ title: 't', prompt: 'p', base: 'main' })

    const u1 = await store.setTaskWorktree(t.id, {
      branch: 'fleet-agent/agent-T-1',
      worktreeName: 'agent-T-1',
      worktreePath: 'C:\\Users\\Admin\\orca\\workspaces\\DeepTutor\\agent-T-1'
    })
    expect(u1.branch).toBe('fleet-agent/agent-T-1')
    expect(u1.worktreeName).toBe('agent-T-1')
    expect(u1.worktreePath).toBe('C:\\Users\\Admin\\orca\\workspaces\\DeepTutor\\agent-T-1')
    expect(u1.base).toBe('main') // 其它字段不动

    // 部分 patch：只改给出的字段（超时自动续跑换 worktree 的场景：名字会带 -N 后缀）
    const u2 = await store.setTaskWorktree(t.id, {
      worktreeName: 'agent-T-1-2',
      worktreePath: 'C:/wt/agent-T-1-2'
    })
    expect(u2.worktreeName).toBe('agent-T-1-2')
    expect(u2.worktreePath).toBe('C:/wt/agent-T-1-2')
    expect(u2.branch).toBe('fleet-agent/agent-T-1') // 未给 → 保持

    // null 清空；非法值抛 TypeError
    const u3 = await store.setTaskWorktree(t.id, { branch: null })
    expect(u3.branch).toBeNull()
    await expect(store.setTaskWorktree(t.id, { branch: 42 })).rejects.toThrow(TypeError)
    await expect(store.setTaskWorktree('T-999', { branch: 'x' })).rejects.toThrow(/T-999/)

    // 全 undefined patch = no-op（返回当前行）
    const u4 = await store.setTaskWorktree(t.id)
    expect(u4.worktreeName).toBe('agent-T-1-2')

    // getTask/listTasks 读到的 TaskRow 带 worktreePath（PR 通道读取入口）
    expect((await store.getTask(t.id)).worktreePath).toBe('C:/wt/agent-T-1-2')
    expect((await store.listTasks())[0].worktreePath).toBe('C:/wt/agent-T-1-2')
  })

  it('setTaskWorktree 可补录 base（PRD 决议 22b：head = fork 点观测值）：落库、其它列不动、未给 base 保持原值', async () => {
    const { store, path } = await makeStore('worktree-base')
    const t = await store.createTask({ title: 't', prompt: 'p' })
    expect(t.base).toBeNull() // 调用方没给 base —— 真机 T-18 导致 fleet.diff/change_summary 停摆的形状

    const u1 = await store.setTaskWorktree(t.id, {
      base: '4dc9557c1e2b',
      branch: 'fleet-agent/agent-T-18',
      worktreePath: 'C:/Users/Admin/orca/workspaces/orca-fleet-console/agent-T-18'
    })
    expect(u1.base).toBe('4dc9557c1e2b')
    expect(u1.branch).toBe('fleet-agent/agent-T-18')
    expect(u1.worktreePath).toBe('C:/Users/Admin/orca/workspaces/orca-fleet-console/agent-T-18')
    expect(u1.title).toBe('t') // 非 patch 列一律不碰
    expect(u1.worktreeName).toBeNull()
    expect(u1.status).toBe('pending_approval')
    // 真落库（不是只改了返回对象）
    expect((await store.getTask(t.id)).base).toBe('4dc9557c1e2b')

    // 不带 base 的后续 patch（换 worktree 重派）不得把已录的 base 冲掉
    const u2 = await store.setTaskWorktree(t.id, {
      worktreeName: 'agent-T-18-2',
      worktreePath: 'C:/wt/agent-T-18-2'
    })
    expect(u2.base).toBe('4dc9557c1e2b')
    expect(u2.worktreeName).toBe('agent-T-18-2')
    expect(u2.worktreePath).toBe('C:/wt/agent-T-18-2')

    // null = 显式清空；非法值抛 TypeError；未知任务抛错（与其余字符串列同口径）
    expect((await store.setTaskWorktree(t.id, { base: null })).base).toBeNull()
    await expect(store.setTaskWorktree(t.id, { base: 42 })).rejects.toThrow(TypeError)
    await expect(store.setTaskWorktree('T-999', { base: 'x' })).rejects.toThrow(/T-999/)

    // 显式 base 的任务：补录分支照常写入，调用方给的 base 不被覆盖（调度器根本不传 base）
    const explicit = await store.createTask({ title: 'e', prompt: 'p', base: 'main' })
    const u3 = await store.setTaskWorktree(explicit.id, { branch: 'fleet-agent/agent-T-2' })
    expect(u3.base).toBe('main')
    expect(u3.branch).toBe('fleet-agent/agent-T-2')

    // 另开连接读同一文件：head 补录的 base 是持久列，重启后仍在
    const other = trackStore(await createFleetStore(path))
    await other.open()
    expect((await other.getTask(explicit.id)).base).toBe('main')
    expect((await other.getTask(t.id)).base).toBeNull()
  })

  it('setTaskReview：prUrl/diffStat 持久化（PR 通道契约名）；undefined 保持、null 清空、非法值抛 TypeError', async () => {
    const { store, path } = await makeStore('review')
    const t = await store.createTask({ title: 't', prompt: 'p' })

    const u1 = await store.setTaskReview(t.id, {
      prUrl: 'https://github.com/HKUDS/DeepTutor/pull/42',
      diffStat: '2 files changed, 10 insertions(+)'
    })
    expect(u1.prUrl).toBe('https://github.com/HKUDS/DeepTutor/pull/42')
    expect(u1.diffStat).toBe('2 files changed, 10 insertions(+)')

    const u2 = await store.setTaskReview(t.id, { diffStat: null })
    expect(u2.diffStat).toBeNull()
    expect(u2.prUrl).toBe('https://github.com/HKUDS/DeepTutor/pull/42') // 保持

    await expect(store.setTaskReview(t.id, { prUrl: 7 })).rejects.toThrow(TypeError)
    await expect(store.setTaskReview('T-999', { prUrl: 'x' })).rejects.toThrow(/T-999/)
    await expect(store.setTaskReview(t.id, null)).rejects.toThrow(TypeError)

    // 全缺省 = no-op
    const u3 = await store.setTaskReview(t.id, {})
    expect(u3.prUrl).toBe('https://github.com/HKUDS/DeepTutor/pull/42')

    // 落库真实可见（raw 查询列名）
    const raw = new DatabaseSync(path)
    try {
      const row = raw.prepare('SELECT pr_url, diff_stat FROM tasks WHERE task_id = ?').get(t.id)
      expect(row.pr_url).toBe('https://github.com/HKUDS/DeepTutor/pull/42')
      expect(row.diff_stat).toBeNull()
    } finally {
      raw.close()
    }
  })
})

describe('runs（契约外扩展）', () => {
  it('startRun/finishRun 每次派发尝试一行', async () => {
    const { store, path } = await makeStore('runs')
    const t = await store.createTask({ title: 't', prompt: 'p' })
    await store.transitionTask(t.id, 'queued')

    const r1 = await store.startRun(t.id)
    const r2 = await store.startRun(t.id) // 第二次派发尝试（如超时续跑）
    expect(r1.runId).not.toBe(r2.runId)

    await store.finishRun(r1.runId, { status: 'finished', exitReason: 'completed' })
    await store.finishRun(r2.runId, { status: 'failed', exitReason: 'timeout' })

    const raw = new DatabaseSync(path)
    try {
      const rows = raw
        .prepare(
          'SELECT run_id, task_id, status, started_at, finished_at, exit_reason FROM runs ORDER BY rowid'
        )
        .all()
      expect(rows).toHaveLength(2)
      expect(rows[0].task_id).toBe(t.id)
      expect(rows[0].status).toBe('finished')
      expect(rows[0].exit_reason).toBe('completed')
      expect(rows[1].status).toBe('failed')
      expect(rows[1].exit_reason).toBe('timeout')
      expect(rows[1].started_at).not.toBeNull()
      expect(rows[1].finished_at).not.toBeNull()
    } finally {
      raw.close()
    }

    await expect(store.finishRun('nope')).rejects.toThrow(/nope/)
  })
})

describe('close', () => {
  it('close 后方法抛错、重复 close 为 no-op', async () => {
    const { store } = await makeStore('close')
    await store.close()
    await expect(store.close()).resolves.toBeUndefined()
    await expect(store.getTask('T-1')).rejects.toThrow(/已关闭/)
    await expect(store.createTask({ title: 't', prompt: 'p' })).rejects.toThrow(/已关闭/)
  })
})

describe('F-106 拆单：v3 迁移（parent_task_id / depends_on）', () => {
  /** 手工搭一个到 v2 为止的旧库（带存量行），验证 v3 加列不动老数据、不在旧库上崩。 */
  async function seedLegacyDb(label, { withV3Columns = false } = {}) {
    const dir = await mkdtemp(join(tmpdir(), `fleet-store-${label}-`))
    tmpDirs.push(dir)
    const path = join(dir, 'fleet.db')
    const legacy = new DatabaseSync(path)
    const splitColumns = withV3Columns ? ', parent_task_id TEXT, depends_on TEXT' : ''
    legacy.exec(`
      CREATE TABLE _fleet_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT UNIQUE, title TEXT NOT NULL,
        prompt TEXT NOT NULL, project_id TEXT NOT NULL, status TEXT NOT NULL, agent_kind TEXT NOT NULL,
        base TEXT, branch TEXT, worktree_name TEXT, idempotency_key TEXT UNIQUE,
        timeout_sec INTEGER, max_turns INTEGER, budget_usd REAL, resumed_count INTEGER NOT NULL DEFAULT 0,
        turns_total INTEGER, tokens_total INTEGER, started_at TEXT, finished_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        worktree_path TEXT, pr_url TEXT, diff_stat TEXT${splitColumns}
      );
      CREATE TABLE runs (run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT, finished_at TEXT, exit_reason TEXT);
      CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT, at TEXT NOT NULL);
      CREATE TABLE interventions (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT, at TEXT NOT NULL);
      CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, detail TEXT, at TEXT NOT NULL);
      CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO _fleet_migrations (version, applied_at) VALUES (1, '2026-01-01T00:00:00Z'), (2, '2026-01-01T00:00:00Z');
      INSERT INTO tasks (task_id, title, prompt, project_id, status, agent_kind, created_at, updated_at)
        VALUES ('T-1', '旧任务', 'p', 'P1', 'running', 'qoder', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    `)
    legacy.close()
    return path
  }

  it('v2 旧库升 v3：存量行数据保留、新列 NULL、投影成 dependsOn [] / parentTaskId null', async () => {
    const path = await seedLegacyDb('v3upgrade')
    const store = trackStore(await createFleetStore(path))
    await store.open()

    const row = await store.getTask('T-1')
    expect(row.title).toBe('旧任务')
    expect(row.status).toBe('running')
    expect(row.dependsOn).toEqual([])
    expect(row.parentTaskId).toBeNull()

    const next = await store.createTask({ title: '子任务', prompt: 'p', dependsOn: ['T-1'] })
    expect(next.id).toBe('T-2')
    expect(next.dependsOn).toEqual(['T-1'])
  })

  it('账本没记 v3 但列已存在（账本被清 / 手工补过列）：存在性守卫跳过 ALTER，open 不崩', async () => {
    const path = await seedLegacyDb('v3guarded', { withV3Columns: true })
    const store = trackStore(await createFleetStore(path))
    await expect(store.open()).resolves.toBeUndefined() // 裸 ALTER 在这里会 duplicate column name 炸掉

    const raw = new DatabaseSync(path)
    try {
      // 守卫跳过 v3 的 ALTER，v4/v5/v6 照常补上（runs 消耗列、events.run_id、dedup_key）——账本记到当前版本。
      expect(
        raw
          .prepare('SELECT version FROM _fleet_migrations ORDER BY version')
          .all()
          .map((r) => r.version)
      ).toEqual([1, 2, 3, 4, 5, 6])
    } finally {
      raw.close()
    }
    expect((await store.getTask('T-1')).dependsOn).toEqual([])
  })

  it('depends_on 脏值（非法 JSON）读路径按无依赖处理，不抛、不卡认领', async () => {
    const { store, path } = await makeStore('deps-dirty')
    const t = await store.createTask({ title: 't', prompt: 'p' })
    const raw = new DatabaseSync(path)
    try {
      raw.prepare('UPDATE tasks SET depends_on = ? WHERE task_id = ?').run('{not json', t.id)
    } finally {
      raw.close()
    }
    expect((await store.getTask(t.id)).dependsOn).toEqual([])
    await store.transitionTask(t.id, 'queued')
    expect((await store.claimNextQueued({ projectLimit: 1, globalLimit: 1 })).id).toBe(t.id)
  })
})

describe('F-106 拆单：createTask 依赖/父任务校验', () => {
  it('dependsOn / parentTaskId 落库往返；去重保序；无依赖时列存 NULL', async () => {
    const { store, path } = await makeStore('deps-roundtrip')
    const a = await store.createTask({ title: 'a', prompt: 'p' })
    const b = await store.createTask({ title: 'b', prompt: 'p' })
    const child = await store.createTask({
      title: 'child',
      prompt: 'p',
      parentTaskId: a.id,
      dependsOn: [b.id, a.id, b.id]
    })
    expect(child.dependsOn).toEqual([b.id, a.id]) // 去重且保持首次出现顺序
    expect(child.parentTaskId).toBe(a.id)
    expect((await store.getTask(child.id)).dependsOn).toEqual([b.id, a.id])
    const listed = await store.listTasks({ status: 'pending_approval' })
    expect(listed.find((r) => r.id === child.id).dependsOn).toEqual([b.id, a.id])

    const raw = new DatabaseSync(path)
    try {
      const row = raw
        .prepare('SELECT depends_on, parent_task_id FROM tasks WHERE task_id = ?')
        .get(child.id)
      expect(JSON.parse(row.depends_on)).toEqual([b.id, a.id])
      expect(row.parent_task_id).toBe(a.id)
      expect(
        raw.prepare('SELECT depends_on FROM tasks WHERE task_id = ?').get(a.id).depends_on
      ).toBeNull()
    } finally {
      raw.close()
    }
  })

  it('形状校验：dependsOn 非数组 / 含空串项、parentTaskId 非串都抛 TypeError 且不留残行', async () => {
    const { store } = await makeStore('deps-shape')
    await expect(store.createTask({ title: 't', prompt: 'p', dependsOn: 'T-1' })).rejects.toThrow(
      TypeError
    )
    await expect(
      store.createTask({ title: 't', prompt: 'p', dependsOn: ['T-1', ''] })
    ).rejects.toThrow(/每一项必须是非空字符串/)
    await expect(store.createTask({ title: 't', prompt: 'p', dependsOn: [null] })).rejects.toThrow(
      TypeError
    )
    await expect(store.createTask({ title: 't', prompt: 'p', parentTaskId: 42 })).rejects.toThrow(
      TypeError
    )
    await expect(
      store.createTask({ title: 't', prompt: 'p', parentTaskId: '   ' })
    ).rejects.toThrow(TypeError)
    expect(await store.listTasks()).toEqual([])
  })

  it('引用不存在的任务：报错点名缺失 id（多个一次列全），失败创建不消耗 id 计数', async () => {
    const { store } = await makeStore('deps-missing')
    const a = await store.createTask({ title: 'a', prompt: 'p' })
    await expect(
      store.createTask({ title: 't', prompt: 'p', dependsOn: ['T-99'] })
    ).rejects.toThrow(/引用的任务不存在：T-99/)
    await expect(
      store.createTask({ title: 't', prompt: 'p', dependsOn: [a.id, 'T-98', 'T-97'] })
    ).rejects.toThrow(/引用的任务不存在：T-98、T-97/)
    await expect(
      store.createTask({ title: 't', prompt: 'p', parentTaskId: 'T-99' })
    ).rejects.toThrow(/T-99/)
    const ok = await store.createTask({ title: 'ok', prompt: 'p', dependsOn: [a.id] })
    expect(ok.id).toBe('T-2') // 前三次失败没吃掉 rowid 计数
    expect(ok.dependsOn).toEqual([a.id])
  })

  it('幂等语义不变：同 idempotencyKey 复用原任务，新参数里的 dependsOn 不落库', async () => {
    const { store } = await makeStore('deps-idem')
    const first = await store.createTask({ title: 'a', prompt: 'p', idempotencyKey: 'k1' })
    const again = await store.createTask({
      title: 'b',
      prompt: 'p',
      idempotencyKey: 'k1',
      dependsOn: [first.id]
    })
    expect(again.id).toBe(first.id)
    expect(again.dependsOn).toEqual([])
  })
})

describe('F-106 拆单：setTaskDependencies 环检测（A→B→A）', () => {
  it('补边成环被拒：消息给出完整环路径，原依赖保持不变（抛错即回滚）', async () => {
    const { store } = await makeStore('deps-cycle')
    const a = await store.createTask({ title: 'A', prompt: 'p' }) // T-1
    const b = await store.createTask({ title: 'B', prompt: 'p', dependsOn: [a.id] }) // T-2 → T-1

    await expect(store.setTaskDependencies(a.id, [b.id])).rejects.toThrow(
      /循环依赖 T-1 → T-2 → T-1/
    )
    expect((await store.getTask(a.id)).dependsOn).toEqual([])
    expect((await store.getTask(b.id)).dependsOn).toEqual([a.id])
  })

  it('长环 A→B→C→A 同样被拒（DFS 走两跳）', async () => {
    const { store } = await makeStore('deps-cycle3')
    const a = await store.createTask({ title: 'A', prompt: 'p' })
    const b = await store.createTask({ title: 'B', prompt: 'p', dependsOn: [a.id] })
    const c = await store.createTask({ title: 'C', prompt: 'p', dependsOn: [b.id] })
    await expect(store.setTaskDependencies(a.id, [c.id])).rejects.toThrow(/T-1 → T-3 → T-2 → T-1/)
    expect((await store.getTask(a.id)).dependsOn).toEqual([])
  })

  it('自引用拒绝；未知 id 点名；菱形依赖合法；null 清空；非数组 TypeError', async () => {
    const { store } = await makeStore('deps-self')
    const a = await store.createTask({ title: 'A', prompt: 'p' })
    const b = await store.createTask({ title: 'B', prompt: 'p', dependsOn: [a.id] })
    const c = await store.createTask({ title: 'C', prompt: 'p', dependsOn: [a.id] })
    const d = await store.createTask({ title: 'D', prompt: 'p' })

    await expect(store.setTaskDependencies(a.id, [a.id])).rejects.toThrow(/循环依赖 T-1 → T-1/)
    await expect(store.setTaskDependencies(d.id, ['T-99'])).rejects.toThrow(
      /引用的任务不存在：T-99/
    )
    expect((await store.getTask(d.id)).dependsOn).toEqual([])

    const updated = await store.setTaskDependencies(d.id, [b.id, c.id])
    expect(updated.dependsOn).toEqual([b.id, c.id])
    expect((await store.getTask(d.id)).dependsOn).toEqual([b.id, c.id])

    expect((await store.setTaskDependencies(d.id, null)).dependsOn).toEqual([])
    await expect(store.setTaskDependencies('T-999', [])).rejects.toThrow(/T-999/)
    await expect(store.setTaskDependencies(d.id, 'T-1')).rejects.toThrow(TypeError)
  })

  it('createTask 也走同一套环检测（脏图不会因入口不同而漏网）', async () => {
    const { store, path } = await makeStore('deps-create-cycle')
    const a = await store.createTask({ title: 'A', prompt: 'p' })
    const b = await store.createTask({ title: 'B', prompt: 'p', dependsOn: [a.id] })
    // 手工把 A 的依赖边写成 B（绕过 store 的环检测，模拟脏库）
    const raw = new DatabaseSync(path)
    try {
      raw
        .prepare('UPDATE tasks SET depends_on = ? WHERE task_id = ?')
        .run(JSON.stringify([b.id]), a.id)
    } finally {
      raw.close()
    }
    // 在脏图上再补一条边必须被拒（环检测读的是全量边表，不是单条入参）
    await expect(store.setTaskDependencies(b.id, [a.id])).rejects.toThrow(
      /循环依赖 T-2 → T-1 → T-2/
    )
  })
})

describe('F-106 拆单：claimNextQueued 依赖门控（依赖满足才启动）', () => {
  const queue = (store, taskId) => store.transitionTask(taskId, 'queued', { actor: 'test' })
  /** 已认领（running）的任务推到 done：running → wait_review → done，与调度器同路径。 */
  const finishRunning = async (store, taskId) => {
    await store.transitionTask(taskId, 'wait_review')
    return store.transitionTask(taskId, 'done')
  }
  /** pending_approval 任务推到 done：入队 → 认领（running）→ 收口。 */
  const finishTask = async (store, taskId, limits = { projectLimit: 5, globalLimit: 5 }) => {
    await queue(store, taskId)
    await store.claimNextQueued(limits)
    return finishRunning(store, taskId)
  }

  it('上游未 done 时不认领；上游 done 后立刻可认领', async () => {
    const { store } = await makeStore('gate-basic')
    const upstream = await store.createTask({ title: '上游', prompt: 'p' })
    const child = await store.createTask({ title: '子任务', prompt: 'p', dependsOn: [upstream.id] })
    await queue(store, upstream.id)
    await queue(store, child.id)

    expect((await store.claimNextQueued({ projectLimit: 5, globalLimit: 5 })).id).toBe(upstream.id)
    expect(await store.claimNextQueued({ projectLimit: 5, globalLimit: 5 })).toBeNull()
    expect((await store.getTask(child.id)).status).toBe('queued') // 留在队列，状态与时间戳都不动
    expect((await store.getTask(child.id)).startedAt).toBeNull()

    await store.transitionTask(upstream.id, 'wait_review')
    await store.transitionTask(upstream.id, 'done')
    const claimed = await store.claimNextQueued({ projectLimit: 5, globalLimit: 5 })
    expect(claimed.id).toBe(child.id)
    expect(claimed.startedAt).not.toBeNull()
  })

  it('上游 running / wait_review 都算未满足；failed 时下游保持 queued 不自动失败', async () => {
    const { store } = await makeStore('gate-status')
    const upstream = await store.createTask({ title: '上游', prompt: 'p' })
    const child = await store.createTask({ title: '子任务', prompt: 'p', dependsOn: [upstream.id] })
    await queue(store, upstream.id)
    await queue(store, child.id)
    await store.claimNextQueued({ projectLimit: 5, globalLimit: 5 }) // upstream → running

    expect(await store.claimNextQueued({ projectLimit: 5, globalLimit: 5 })).toBeNull()
    await store.transitionTask(upstream.id, 'wait_review')
    expect(await store.claimNextQueued({ projectLimit: 5, globalLimit: 5 })).toBeNull()

    await store.transitionTask(upstream.id, 'failed', { reason: 'boom' })
    expect(await store.claimNextQueued({ projectLimit: 5, globalLimit: 5 })).toBeNull()
    expect((await store.getTask(child.id)).status).toBe('queued') // 不跟着失败
    expect((await store.listEvents(child.id)).map((e) => e.kind)).toEqual(['transition']) // 只有一条入队记录

    // 人工把上游带答复重跑并做完，下游才解锁
    await store.transitionTask(upstream.id, 'queued')
    await store.claimNextQueued({ projectLimit: 5, globalLimit: 5 })
    await store.transitionTask(upstream.id, 'wait_review')
    await store.transitionTask(upstream.id, 'done')
    expect((await store.claimNextQueued({ projectLimit: 5, globalLimit: 5 })).id).toBe(child.id)
  })

  it('队首被依赖卡住不顶死后来的可跑任务（跳过而非阻塞）', async () => {
    const { store } = await makeStore('gate-skip')
    const upstream = await store.createTask({ title: '上游', prompt: 'p' }) // T-1 停在 pending_approval
    const blocked = await store.createTask({ title: '被卡', prompt: 'p', dependsOn: [upstream.id] }) // T-2
    const free = await store.createTask({ title: '自由', prompt: 'p' }) // T-3
    await queue(store, blocked.id)
    await queue(store, free.id)

    expect((await store.claimNextQueued({ projectLimit: 5, globalLimit: 5 })).id).toBe(free.id)
    expect((await store.getTask(blocked.id)).status).toBe('queued')
  })

  it('多依赖：全部 done 才解锁（部分完成仍阻塞）', async () => {
    const { store } = await makeStore('gate-multi')
    const a = await store.createTask({ title: 'A', prompt: 'p' })
    const b = await store.createTask({ title: 'B', prompt: 'p' })
    const child = await store.createTask({ title: 'child', prompt: 'p', dependsOn: [a.id, b.id] })
    await queue(store, child.id)

    await finishTask(store, a.id)
    expect(await store.claimNextQueued({ projectLimit: 5, globalLimit: 5 })).toBeNull() // b 还没好

    await queue(store, b.id)
    await store.claimNextQueued({ projectLimit: 5, globalLimit: 5 }) // 领到 b（child 仍被门控）
    await store.transitionTask(b.id, 'wait_review')
    expect(await store.claimNextQueued({ projectLimit: 5, globalLimit: 5 })).toBeNull()
    await store.transitionTask(b.id, 'done')
    expect((await store.claimNextQueued({ projectLimit: 5, globalLimit: 5 })).id).toBe(child.id)
  })

  it('依赖链 A→B→C 严格按依赖顺序认领，链上每一步只领一个', async () => {
    const { store } = await makeStore('gate-chain')
    const a = await store.createTask({ title: 'A', prompt: 'p' })
    const b = await store.createTask({ title: 'B', prompt: 'p', dependsOn: [a.id] })
    const c = await store.createTask({ title: 'C', prompt: 'p', dependsOn: [b.id] })
    for (const id of [a.id, b.id, c.id]) await queue(store, id)

    const order = []
    for (let i = 0; i < 3; i += 1) {
      const claimed = await store.claimNextQueued({ projectLimit: 5, globalLimit: 5 })
      if (claimed === null) break
      order.push(claimed.id)
      await finishRunning(store, claimed.id)
    }
    expect(order).toEqual([a.id, b.id, c.id])
  })

  it('parentTaskId 是血缘不是依赖：父任务未完成时子任务照领', async () => {
    const { store } = await makeStore('gate-parent')
    const parent = await store.createTask({ title: '父', prompt: 'p' })
    const child = await store.createTask({ title: '子', prompt: 'p', parentTaskId: parent.id })
    expect(child.parentTaskId).toBe(parent.id)
    expect(child.dependsOn).toEqual([])
    await queue(store, child.id)
    expect((await store.claimNextQueued({ projectLimit: 5, globalLimit: 5 })).id).toBe(child.id)
  })
})

describe('runs 生命周期（F-303 run 消耗）', () => {
  /** @param {any} store @param {string} taskId */
  const queue = (store, taskId) => store.transitionTask(taskId, 'queued', { actor: 'test' })

  /** 建 v3 形状的老库：runs 没有 v4 的四个消耗列，账本只记到 3。 */
  async function seedV3Db(label, { withV4Columns = false, openRun = false } = {}) {
    const dir = await mkdtemp(join(tmpdir(), `fleet-store-${label}-`))
    tmpDirs.push(dir)
    const path = join(dir, 'fleet.db')
    const legacy = new DatabaseSync(path)
    const v4Cols = withV4Columns
      ? ', base_turns INTEGER, base_tokens INTEGER, turns INTEGER, tokens INTEGER'
      : ''
    const at = '2026-01-01T00:00:00Z'
    legacy.exec(`
      CREATE TABLE _fleet_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT UNIQUE, title TEXT NOT NULL,
        prompt TEXT NOT NULL, project_id TEXT NOT NULL, status TEXT NOT NULL, agent_kind TEXT NOT NULL,
        base TEXT, branch TEXT, worktree_name TEXT, idempotency_key TEXT UNIQUE,
        timeout_sec INTEGER, max_turns INTEGER, budget_usd REAL, resumed_count INTEGER NOT NULL DEFAULT 0,
        turns_total INTEGER, tokens_total INTEGER, started_at TEXT, finished_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        worktree_path TEXT, pr_url TEXT, diff_stat TEXT, parent_task_id TEXT, depends_on TEXT
      );
      CREATE TABLE runs (run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL,
        started_at TEXT, finished_at TEXT, exit_reason TEXT${v4Cols});
      CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT, at TEXT NOT NULL);
      CREATE TABLE interventions (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT, at TEXT NOT NULL);
      CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, detail TEXT, at TEXT NOT NULL);
      CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO _fleet_migrations (version, applied_at) VALUES (1, '${at}'), (2, '${at}'), (3, '${at}');
      INSERT INTO tasks (task_id, title, prompt, project_id, status, agent_kind, created_at, updated_at)
        VALUES ('T-1', '旧任务', 'p', 'P1', 'running', 'qoder', '${at}', '${at}');
      ${openRun ? `INSERT INTO runs (run_id, task_id, status, started_at, finished_at, exit_reason) VALUES ('r-legacy', 'T-1', 'running', '${at}', NULL, NULL);` : ''}
    `)
    legacy.close()
    return path
  }

  it('认领开一行未收口的 run（基线 = 认领时刻的累计用量）', async () => {
    const { store } = await makeStore('run-open')
    const t = await store.createTask({ title: 't', prompt: 'p' })
    await queue(store, t.id)
    await store.updateUsage(t.id, { turns: 2, tokens: 300 }) // 上一轮遗留的累计（本轮基线应记这个）
    expect((await store.claimNextQueued({ projectLimit: 1, globalLimit: 1 })).id).toBe(t.id)

    const runs = await store.listRuns(t.id)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({
      taskId: t.id,
      status: 'running',
      finishedAt: null,
      exitReason: null,
      baseTurns: 2,
      baseTokens: 300,
      turns: null,
      tokens: null
    })
    expect(runs[0].runId).toMatch(/-/)
  })

  it('离开 running 收口：exit_reason 取迁移 reason，turns/tokens 记本轮差值', async () => {
    const { store } = await makeStore('run-close')
    const t = await store.createTask({ title: 't', prompt: 'p' })
    await queue(store, t.id)
    await store.claimNextQueued({ projectLimit: 1, globalLimit: 1 })
    await store.updateUsage(t.id, { turns: 4, tokens: 1200 })
    await store.transitionTask(t.id, 'wait_review', { reason: 'agent_done', actor: 'scheduler' })

    const runs = await store.listRuns(t.id)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({
      status: 'wait_review',
      exitReason: 'agent_done',
      baseTurns: null,
      turns: 4,
      tokens: 1200
    })
    expect(runs[0].finishedAt).not.toBeNull()
  })

  it('超时续跑：每轮派发一行，第二轮基线 = 第一轮结束后的累计', async () => {
    const { store } = await makeStore('run-resume')
    const t = await store.createTask({ title: 't', prompt: 'p' })
    await queue(store, t.id)

    await store.claimNextQueued({ projectLimit: 1, globalLimit: 1 })
    await store.updateUsage(t.id, { turns: 2, tokens: 100 })
    await store.transitionTask(t.id, 'paused', { reason: 'timeout', actor: 'scheduler' })
    await store.transitionTask(t.id, 'queued', {
      reason: 'timeout_auto_resume',
      actor: 'scheduler'
    })

    await store.claimNextQueued({ projectLimit: 1, globalLimit: 1 })
    await store.updateUsage(t.id, { turns: 1, tokens: 50 })
    await store.transitionTask(t.id, 'wait_review', { reason: 'agent_done', actor: 'scheduler' })

    const runs = await store.listRuns(t.id)
    expect(runs).toHaveLength(2)
    expect(runs[0]).toMatchObject({
      status: 'paused',
      exitReason: 'timeout',
      turns: 2,
      tokens: 100
    })
    expect(runs[1]).toMatchObject({ baseTurns: 2, baseTokens: 100, turns: 1, tokens: 50 })
    // 任务累计仍是总账口径（两轮之和），run 只是分段
    expect(await store.getUsage(t.id)).toEqual({ turns: 3, tokens: 150 })
  })

  it('用量未知 → 消耗列保持 NULL，不拿 0 冒充真实消耗', async () => {
    const { store } = await makeStore('run-unknown')
    const t = await store.createTask({ title: 't', prompt: 'p' })
    await queue(store, t.id)
    await store.claimNextQueued({ projectLimit: 1, globalLimit: 1 })
    await store.transitionTask(t.id, 'failed', { reason: 'agent_error', actor: 'scheduler' })

    const runs = await store.listRuns(t.id)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({
      status: 'failed',
      exitReason: 'agent_error',
      turns: null,
      tokens: null
    })
  })

  it('已有未收口行时不再开第二行（升级前的残缺 run 不会被顶成新轮次）', async () => {
    const { store, path } = await makeStore('run-single-open')
    const t = await store.createTask({ title: 't', prompt: 'p' })
    await queue(store, t.id)
    const raw = new DatabaseSync(path)
    try {
      raw
        .prepare(
          'INSERT INTO runs (run_id, task_id, status, started_at, finished_at, exit_reason) VALUES (?, ?, ?, ?, NULL, NULL)'
        )
        .run('r-open', t.id, 'running', '2026-01-01T00:00:00Z')
    } finally {
      raw.close()
    }
    await store.transitionTask(t.id, 'running', { reason: 'launch', actor: 'test' })
    expect(await store.listRuns(t.id)).toHaveLength(1)
    // 收口走的是那行老 run，新列照样填上
    await store.updateUsage(t.id, { turns: 7 })
    await store.transitionTask(t.id, 'wait_review', { reason: 'agent_done' })
    const runs = await store.listRuns(t.id)
    expect(runs).toHaveLength(1)
    expect(runs[0].runId).toBe('r-open')
    expect(runs[0].turns).toBe(7)
  })

  it('v3 老库一路升到 v6：runs 补消耗列与入账高水位列、存量行 NULL、账本记到 6', async () => {
    const path = await seedV3Db('v4upgrade')
    const store = trackStore(await createFleetStore(path))
    await store.open()

    const raw = new DatabaseSync(path)
    try {
      expect(
        raw
          .prepare('SELECT version FROM _fleet_migrations ORDER BY version')
          .all()
          .map((r) => r.version)
      ).toEqual([1, 2, 3, 4, 5, 6])
      expect(
        raw
          .prepare('PRAGMA table_info(runs)')
          .all()
          .map((c) => c.name)
      ).toEqual(expect.arrayContaining(['base_turns', 'base_tokens', 'turns', 'tokens']))
      expect(raw.prepare('SELECT turns, tokens FROM runs').all()).toEqual([])
    } finally {
      raw.close()
    }
    // 老库的 running 任务没有 run 行：收口不崩、也不虚开一行
    await expect(
      store.transitionTask('T-1', 'wait_review', { reason: 'agent_done' })
    ).resolves.toMatchObject({
      status: 'wait_review'
    })
    expect(await store.listRuns('T-1')).toEqual([])
  })

  it('账本没记 v4 但列已存在（账本被清 / 手工补过列）：守卫跳过 ALTER，open 不崩', async () => {
    const path = await seedV3Db('v4guarded', { withV4Columns: true, openRun: true })
    const store = trackStore(await createFleetStore(path))
    await expect(store.open()).resolves.toBeUndefined()

    expect((await store.listRuns('T-1'))[0]).toMatchObject({ runId: 'r-legacy', finishedAt: null })
    await store.updateUsage('T-1', { turns: 5, tokens: 900 })
    await store.transitionTask('T-1', 'wait_review', { reason: 'agent_done' })
    expect((await store.listRuns('T-1'))[0]).toMatchObject({
      turns: 5,
      tokens: 900,
      exitReason: 'agent_done'
    })
  })

  it('startRun/finishRun 显式通道不受自动开闭影响；listRuns 未知任务抛错', async () => {
    const { store } = await makeStore('run-explicit')
    const t = await store.createTask({ title: 't', prompt: 'p' })
    const r1 = await store.startRun(t.id)
    const r2 = await store.startRun(t.id)
    expect(r2.runId).not.toBe(r1.runId)
    await store.finishRun(r1.runId, { status: 'finished', exitReason: 'completed' })

    const runs = await store.listRuns(t.id)
    expect(runs.map((r) => r.runId)).toEqual([r1.runId, r2.runId])
    expect(runs[0]).toMatchObject({ exitReason: 'completed', finishedAt: expect.any(String) })
    expect(runs[1].finishedAt).toBeNull()
    await expect(store.listRuns('T-404')).rejects.toThrow(/T-404/)
  })
})

describe('F-601 事件可按 run 查询：v5 迁移（events.run_id）', () => {
  /** 建 v4 形状的老库：events 没有 run_id 列，账本记到 4，带存量任务/run/事件行。 */
  async function seedV4Db(label, { withV5Column = false } = {}) {
    const dir = await mkdtemp(join(tmpdir(), `fleet-store-${label}-`))
    tmpDirs.push(dir)
    const path = join(dir, 'fleet.db')
    const legacy = new DatabaseSync(path)
    const v5Col = withV5Column ? ', run_id TEXT' : ''
    const v5Val = withV5Column ? ", 'r-legacy'" : ''
    const at = '2026-01-01T00:00:00Z'
    legacy.exec(`
      CREATE TABLE _fleet_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT UNIQUE, title TEXT NOT NULL,
        prompt TEXT NOT NULL, project_id TEXT NOT NULL, status TEXT NOT NULL, agent_kind TEXT NOT NULL,
        base TEXT, branch TEXT, worktree_name TEXT, idempotency_key TEXT UNIQUE,
        timeout_sec INTEGER, max_turns INTEGER, budget_usd REAL, resumed_count INTEGER NOT NULL DEFAULT 0,
        turns_total INTEGER, tokens_total INTEGER, started_at TEXT, finished_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        worktree_path TEXT, pr_url TEXT, diff_stat TEXT, parent_task_id TEXT, depends_on TEXT
      );
      CREATE TABLE runs (run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL,
        started_at TEXT, finished_at TEXT, exit_reason TEXT,
        base_turns INTEGER, base_tokens INTEGER, turns INTEGER, tokens INTEGER);
      CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, kind TEXT NOT NULL,
        payload TEXT, at TEXT NOT NULL${v5Col});
      CREATE TABLE interventions (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT, at TEXT NOT NULL);
      CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, detail TEXT, at TEXT NOT NULL);
      CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO _fleet_migrations (version, applied_at) VALUES (1, '${at}'), (2, '${at}'), (3, '${at}'), (4, '${at}');
      INSERT INTO tasks (task_id, title, prompt, project_id, status, agent_kind, turns_total, tokens_total, created_at, updated_at)
        VALUES ('T-1', '旧任务', 'p', 'P1', 'wait_review', 'qoder', 3, 900, '${at}', '${at}');
      INSERT INTO runs (run_id, task_id, status, started_at, finished_at, exit_reason, base_turns, base_tokens, turns, tokens)
        VALUES ('r-legacy', 'T-1', 'wait_review', '${at}', '${at}', 'agent_done', 0, 0, 3, 900);
      INSERT INTO events (task_id, kind, payload, at${withV5Column ? ', run_id' : ''})
        VALUES ('T-1', 'launched', '{"paneKey":"term-1"}', '${at}'${v5Val});
      INSERT INTO events (task_id, kind, payload, at${withV5Column ? ', run_id' : ''})
        VALUES ('T-1', 'transition', '{"from":"queued","to":"running"}', '${at}'${v5Val});
    `)
    legacy.close()
    return path
  }

  it('v4 老库升到 v6：events 补 run_id / dedup_key，存量行原样保留且归属与键都 NULL、账本记到 6', async () => {
    const path = await seedV4Db('v5upgrade')
    const store = trackStore(await createFleetStore(path))
    await store.open()

    const raw = new DatabaseSync(path)
    try {
      expect(
        raw
          .prepare('SELECT version FROM _fleet_migrations ORDER BY version')
          .all()
          .map((r) => r.version)
      ).toEqual([1, 2, 3, 4, 5, 6])
      expect(
        raw
          .prepare('PRAGMA table_info(events)')
          .all()
          .map((c) => c.name)
      ).toEqual(expect.arrayContaining(['run_id', 'dedup_key']))
      // D83 硬性边界：迁移**不动存量**——老行的幂等键一律 NULL（部分索引因此不约束它们，
      // 迁移不会在已有重复行的库上崩），重复行原样留在库里等人拍板，本单只保证不再新增。
      expect(
        raw
          .prepare('SELECT dedup_key FROM events')
          .all()
          .map((r) => r.dedup_key)
      ).toEqual([null, null])
    } finally {
      raw.close()
    }
    // 存量数据不搬不丢：两条旧事件读回齐全；归属保持 NULL（事后无法判定是哪一轮，不虚贴）
    const evs = await store.listEvents('T-1')
    expect(evs.map((e) => e.kind)).toEqual(['launched', 'transition'])
    expect(evs.map((e) => e.runId)).toEqual([null, null])
    expect((await store.listRuns('T-1'))[0]).toMatchObject({
      runId: 'r-legacy',
      turns: 3,
      tokens: 900
    })
  })

  it('账本没记 v5 但 run_id 列已存在（账本被清 / 手工补过列）：守卫跳过 ALTER，open 不崩', async () => {
    const path = await seedV4Db('v5guarded', { withV5Column: true })
    const store = trackStore(await createFleetStore(path))
    await expect(store.open()).resolves.toBeUndefined()
    // 手工贴过的归属照读不误
    expect((await store.listEvents('T-1', { runId: 'r-legacy' })).map((e) => e.kind)).toEqual([
      'launched',
      'transition'
    ])
  })

  it('两轮派发（超时续跑）：transition 自动盖章，事件按 runId 分开查、不传时全量', async () => {
    const { store } = await makeStore('run-split')
    const t = await store.createTask({ title: 't', prompt: 'p' })
    await store.transitionTask(t.id, 'queued', { actor: 'test' })

    // 第一轮：claim 开 run A；launched 显式归 A；离开 running 的 transition 自动归 A
    await store.claimNextQueued({ projectLimit: 1, globalLimit: 1 })
    const runA = (await store.listRuns(t.id)).find((r) => r.finishedAt === null)
    await store.appendEvent(t.id, 'launched', { paneKey: 'term-1' }, { runId: runA.runId })
    await store.updateUsage(t.id, { turns: 2 })
    await store.transitionTask(t.id, 'paused', { reason: 'timeout' })
    await store.transitionTask(t.id, 'queued', { reason: 'timeout_auto_resume' })

    // 第二轮：新 run B
    await store.claimNextQueued({ projectLimit: 1, globalLimit: 1 })
    const runB = (await store.listRuns(t.id)).find((r) => r.finishedAt === null)
    expect(runB.runId).not.toBe(runA.runId)
    await store.appendEvent(t.id, 'launched', { paneKey: 'term-2' }, { runId: runB.runId })
    await store.transitionTask(t.id, 'wait_review', { reason: 'agent_done' })

    const a = await store.listEvents(t.id, { runId: runA.runId })
    expect(a.map((e) => e.kind)).toEqual(['launched', 'transition'])
    expect(a[1].payload).toMatchObject({ from: 'running', to: 'paused' })
    const b = await store.listEvents(t.id, { runId: runB.runId })
    expect(b.map((e) => e.kind)).toEqual(['launched', 'transition'])
    expect(b[1].payload).toMatchObject({ from: 'running', to: 'wait_review' })
    // 两轮互不串线；全量链按插入序，派发前的排队 transition 归属 NULL
    expect((await store.listEvents(t.id)).map((e) => e.runId)).toEqual([
      null,
      runA.runId,
      runA.runId,
      null,
      runB.runId,
      runB.runId
    ])
  })

  it('transitionTask 进 running 也盖章；未收口残行复用其 run_id（不新开第二轮）', async () => {
    const { store, path } = await makeStore('run-reuse')
    const t = await store.createTask({ title: 't', prompt: 'p' })
    await store.transitionTask(t.id, 'queued', { actor: 'test' })
    const raw = new DatabaseSync(path)
    try {
      raw
        .prepare(
          'INSERT INTO runs (run_id, task_id, status, started_at, finished_at, exit_reason) VALUES (?, ?, ?, ?, NULL, NULL)'
        )
        .run('r-open', t.id, 'running', '2026-01-01T00:00:00Z')
    } finally {
      raw.close()
    }
    await store.transitionTask(t.id, 'running', { reason: 'launch', actor: 'test' })
    const scoped = await store.listEvents(t.id, { runId: 'r-open' })
    expect(scoped.map((e) => [e.kind, e.payload.to])).toEqual([['transition', 'running']])
  })

  it('派发前事件 run_id 为 NULL：不带 runId 的查询照常可见；未知 runId 查空；空串不过滤', async () => {
    const { store } = await makeStore('no-run')
    const t = await store.createTask({ title: 't', prompt: 'p' })
    await store.transitionTask(t.id, 'queued', { actor: 'test' })
    // 旧调用姿势（不传 opts）照常工作，归属 NULL
    const e = await store.appendEvent(t.id, 'dependency', { text: '等 T-0' })
    expect(e.runId).toBeNull()

    const all = await store.listEvents(t.id)
    expect(all.map((ev) => ev.kind)).toEqual(['transition', 'dependency'])
    expect(all.every((ev) => ev.runId === null)).toBe(true)
    expect(await store.listEvents(t.id, { runId: 'r-none' })).toEqual([])
    expect(await store.listEvents(t.id, { runId: '' })).toHaveLength(2)
  })
})

describe('listAudits：审计读通道（F-406）', () => {
  it('默认最新优先、detail 往返 JSON；不传 taskId 时返回全局流', async () => {
    const { store } = await makeStore('audit-read')
    const t = await store.createTask({ title: 't', prompt: 'p' })
    await store.appendAudit('launch', { taskId: t.id, runId: 'r-1' })
    await store.appendAudit('timeout_resume', { taskId: t.id, attempt: 1 })
    await store.appendAudit('usage.tui_unavailable', { reason: 'no sessions' })

    const all = await store.listAudits()
    expect(all.map((a) => a.kind)).toEqual(['usage.tui_unavailable', 'timeout_resume', 'launch'])
    expect(all[0]).toMatchObject({ detail: { reason: 'no sessions' }, at: expect.any(String) })
    expect(all[0].id).toBeGreaterThan(all[2].id)
    expect(all[2].detail).toEqual({ taskId: t.id, runId: 'r-1' })
  })

  it('按 taskId 在 SQL 里过滤；脏 detail（非 JSON / 无 taskId / NULL）不误匹配但仍可读回', async () => {
    const { store, path } = await makeStore('audit-filter')
    const a = await store.createTask({ title: 'a', prompt: 'p' })
    const b = await store.createTask({ title: 'b', prompt: 'p' })
    await store.appendAudit('launch', { taskId: a.id })
    await store.appendAudit('resume', { taskId: b.id })
    await store.appendAudit('guard', null)
    const raw = new DatabaseSync(path)
    try {
      raw
        .prepare('INSERT INTO audit (kind, detail, at) VALUES (?, ?, ?)')
        .run('legacy', 'not-json{', '2026-01-01T00:00:00.000Z')
    } finally {
      raw.close()
    }

    expect((await store.listAudits({ taskId: a.id })).map((r) => r.kind)).toEqual(['launch'])
    // 未知 taskId：全局流没有这个归属，返回空而不抛（audit 无 task 外键约束）
    expect(await store.listAudits({ taskId: 'T-404' })).toEqual([])
    // 空串与不传同口径（视为不过滤），避免调用方拼出空条件把链清空
    expect(await store.listAudits({ taskId: '' })).toHaveLength(4)

    const all = await store.listAudits()
    expect(all.map((r) => r.kind)).toEqual(['legacy', 'guard', 'resume', 'launch'])
    expect(all[0].detail).toBe('not-json{') // parseJson 解析失败原样回吐
    expect(all[1].detail).toBeNull()
  })

  it('limit 有界：只给正整数生效，非法值退回 200，超上限夹到 1000', async () => {
    const { store, path } = await makeStore('audit-limit')
    const raw = new DatabaseSync(path)
    try {
      raw.exec('BEGIN')
      const ins = raw.prepare('INSERT INTO audit (kind, detail, at) VALUES (?, ?, ?)')
      for (let i = 1; i <= 1005; i += 1) {
        ins.run(
          `k${i}`,
          JSON.stringify({ taskId: i % 2 ? 'T-1' : 'T-2', i }),
          `2026-01-01T00:00:00.${String(i).padStart(3, '0')}Z`
        )
      }
      raw.exec('COMMIT')
    } finally {
      raw.close()
    }

    const five = await store.listAudits({ limit: 5 })
    expect(five.map((r) => r.kind)).toEqual(['k1005', 'k1004', 'k1003', 'k1002', 'k1001'])
    // 合法上限：正好 1000 条，超出的被夹住
    expect(await store.listAudits({ limit: 1000 })).toHaveLength(1000)
    expect(await store.listAudits({ limit: 999_999 })).toHaveLength(1000)
    // 非法值（含 Infinity——不给"无界读"开口子）一律退回默认 200
    for (const bad of [0, -3, NaN, Infinity, '1000', null, undefined]) {
      expect(await store.listAudits({ limit: bad })).toHaveLength(200)
    }
    // 过滤路径同样有界
    expect(await store.listAudits({ taskId: 'T-1', limit: 50 })).toHaveLength(50)
    expect(await store.listAudits({ taskId: 'T-1' })).toHaveLength(200)
  })
})

describe('listSlotOccupancy：占槽明细（D8 饿死可见性的只读事实源）', () => {
  /** 建一条任务并沿合法路径迁到目标状态（pending_approval → queued → …）。 */
  const PATHS = {
    queued: ['queued'],
    running: ['queued', 'running'],
    wait_review: ['queued', 'running', 'wait_review'],
    paused: ['queued', 'running', 'paused'],
    failed: ['queued', 'running', 'failed'],
    done: ['queued', 'running', 'wait_review', 'done']
  }
  async function makeAtStatus(store, projectId, title, to) {
    const t = await store.createTask({
      title,
      prompt: `prompt:${title}`,
      projectId,
      idempotencyKey: `${projectId}:${title}`
    })
    for (const status of PATHS[to]) await store.transitionTask(t.id, status, { actor: 'test' })
    return await store.getTask(t.id)
  }

  it('真值表：running / wait_review 计入 holders；queued 只计 blockedCount；pending_approval / paused / failed / done 两边都不计', async () => {
    const { store } = await makeStore('occupancy-truth')
    const running = await makeAtStatus(store, 'P1', 'run', 'running')
    const review = await makeAtStatus(store, 'P1', 'review', 'wait_review')
    const q1 = await makeQueued(store, 'P1', 'q1')
    const q2 = await makeQueued(store, 'P1', 'q2')
    await makeAtStatus(store, 'P1', 'paused', 'paused')
    await makeAtStatus(store, 'P1', 'failed', 'failed')
    await makeAtStatus(store, 'P1', 'done', 'done')
    // pending_approval：只创建、不入队
    const pending = await store.createTask({ title: 'pending', prompt: 'p', projectId: 'P1' })

    const [entry] = await store.listSlotOccupancy('P1')
    expect(entry.projectId).toBe('P1')
    expect(entry.holders.map((h) => h.taskId).sort()).toEqual([running.id, review.id].sort())
    expect(entry.holders.map((h) => h.status).sort()).toEqual(['running', 'wait_review'])
    expect(entry.blockedCount).toBe(2)
    // 被挡的是 queued 本身，不是 pending_approval / 终态
    expect(entry.holders.map((h) => h.taskId)).not.toContain(pending.id)
    expect(entry.holders.map((h) => h.taskId)).not.toContain(q1.id)
    expect(entry.holders.map((h) => h.taskId)).not.toContain(q2.id)
    expect((await store.getTask(q1.id)).status).toBe('queued')
  })

  it('holders 带 title / updatedAt 且按挂得最久的在前排序；oldestQueuedAt 是最早入队时刻', async () => {
    const { store } = await makeStore('occupancy-order')
    const old = await makeAtStatus(store, 'P1', '甲任务', 'wait_review')
    await sleep(5)
    const fresh = await makeAtStatus(store, 'P1', '乙任务', 'running')
    await sleep(5)
    const q1 = await store.getTask((await makeQueued(store, 'P1', 'q1')).id)
    await sleep(5)
    const q2 = await store.getTask((await makeQueued(store, 'P1', 'q2')).id)

    const [entry] = await store.listSlotOccupancy('P1')
    expect(entry.holders.map((h) => h.taskId)).toEqual([old.id, fresh.id])
    expect(entry.holders[0].title).toBe('甲任务')
    expect(entry.holders[0].status).toBe('wait_review')
    expect(entry.holders[0].updatedAt).toBe(old.updatedAt)
    // 升序不变式（同一毫秒的行由 rowid 兜底，故断言有序而非硬编码 id 序列）
    const stamps = entry.holders.map((h) => h.updatedAt)
    expect([...stamps].sort()).toEqual(stamps)
    expect(entry.blockedCount).toBe(2)
    expect(entry.oldestQueuedAt).toBe(q1.updatedAt)
    expect(entry.oldestQueuedAt < q2.updatedAt).toBe(true)
  })

  it('没有占槽任务时 holders 为空、oldestQueuedAt 仍有值（纯排队项目也是合法明细）', async () => {
    const { store } = await makeStore('occupancy-empty-holders')
    const q = await makeQueued(store, 'P9', 'only-queued')
    const queuedRow = await store.getTask(q.id)
    const [entry] = await store.listSlotOccupancy('P9')
    expect(entry).toEqual({
      projectId: 'P9',
      holders: [],
      blockedCount: 1,
      oldestQueuedAt: queuedRow.updatedAt
    })
  })

  it('全部项目：按 projectId 升序返回，只有终态的项目不出现', async () => {
    const { store } = await makeStore('occupancy-all')
    await makeQueued(store, 'P2', 'p2-q')
    await makeQueued(store, 'P1', 'p1-q')
    const done = await makeQueued(store, 'P3', 'p3-done')
    await store.transitionTask(done.id, 'running', { actor: 'test' })
    await store.transitionTask(done.id, 'wait_review', { actor: 'test' })
    await store.transitionTask(done.id, 'done', { actor: 'test' })

    const all = await store.listSlotOccupancy()
    expect(all.map((e) => e.projectId)).toEqual(['P1', 'P2'])
    expect(all.every((e) => e.blockedCount === 1 && e.holders.length === 0)).toBe(true)
    expect(all[0].oldestQueuedAt).not.toBeNull()
    // 指定一个没有任何在途任务的项目 → 空数组（不是「有项目、零占槽」）
    expect(await store.listSlotOccupancy('P3')).toEqual([])
  })

  it('纯读：不改任务行、不写 events / audit / runs；空库返回空数组', async () => {
    const { store } = await makeStore('occupancy-readonly')
    expect(await store.listSlotOccupancy()).toEqual([])
    expect(await store.listSlotOccupancy('P1')).toEqual([])

    const t = await makeQueued(store, 'P1', 'q')
    await store.appendAudit('probe', { taskId: t.id })
    const before = await store.getTask(t.id)
    const auditsBefore = await store.listAudits()
    const eventsBefore = await store.listEvents(t.id)

    await store.listSlotOccupancy()
    await store.listSlotOccupancy('P1')

    expect(await store.getTask(t.id)).toEqual(before)
    expect(await store.listAudits()).toEqual(auditsBefore)
    expect(await store.listEvents(t.id)).toEqual(eventsBefore)
  })

  it('口径与 claimNextQueued 一致：holders.length >= projectLimit 时该项目确实领不到', async () => {
    const { store } = await makeStore('occupancy-claim-parity')
    const h1 = await makeAtStatus(store, 'P1', 'h1', 'wait_review')
    const h2 = await makeAtStatus(store, 'P1', 'h2', 'wait_review')
    const h3 = await makeAtStatus(store, 'P1', 'h3', 'running')
    const blocked = await makeQueued(store, 'P1', 'blocked')

    const [entry] = await store.listSlotOccupancy('P1')
    expect(entry.holders.length).toBe(3)
    expect(entry.blockedCount).toBe(1)
    expect(await store.claimNextQueued({ projectLimit: 3, globalLimit: 8 })).toBeNull()

    // 放行一条待评审 → 名额释放，明细与 claim 同步反映
    await store.transitionTask(h1.id, 'done', { actor: 'test' })
    const after = await store.listSlotOccupancy('P1')
    expect(after[0].holders.map((h) => h.taskId).sort()).toEqual([h2.id, h3.id].sort())
    expect(after[0].blockedCount).toBe(1)
    expect((await store.claimNextQueued({ projectLimit: 3, globalLimit: 8 }))?.id).toBe(blocked.id)
  })

  it('重新入队的任务按最近一次进队列的时刻算（updatedAt 覆盖 createdAt，不虚报排队时长）', async () => {
    const { store, path } = await makeStore('occupancy-requeue')
    const t = await makeQueued(store, 'P1', 're-queued')
    const firstQueuedAt = (await store.getTask(t.id)).updatedAt
    await store.transitionTask(t.id, 'running', { actor: 'test' })
    await store.transitionTask(t.id, 'paused', { actor: 'test' })
    await sleep(5)
    await store.transitionTask(t.id, 'queued', { reason: 'resumed_by_user', actor: 'test' })

    // 直接把 created_at 改到过去，模拟「很久以前建、刚刚才重新排队」的行
    const raw = new DatabaseSync(path)
    try {
      raw
        .prepare('UPDATE tasks SET created_at = ? WHERE task_id = ?')
        .run('2020-01-01T00:00:00.000Z', t.id)
    } finally {
      raw.close()
    }

    const [entry] = await store.listSlotOccupancy('P1')
    expect(entry.blockedCount).toBe(1)
    expect(entry.oldestQueuedAt).not.toBe('2020-01-01T00:00:00.000Z')
    expect(entry.oldestQueuedAt >= firstQueuedAt).toBe(true)
    expect(entry.oldestQueuedAt).toBe((await store.getTask(t.id)).updatedAt)
  })
})

describe('D66 对照：observer 快照 active 与本库的调度门限同口径（真库，非替身）', () => {
  /** observer 只用到这两条宿主方法（见 worker/observer/observer.mjs 的 host 校验）。 */
  const hostStub = {
    has: () => true,
    workspace: { list: async () => ({ workspaces: [], truncated: false }) },
    agent: { list: async () => ({ agents: [] }) }
  }

  it('同一个 store 实例：快照 active === listSlotOccupancy 占槽数 === claimNextQueued 的门限', async () => {
    const { store } = await makeStore('d66-snapshot-parity')
    const walk = async (taskId, ...path) => {
      for (const status of path) await store.transitionTask(taskId, status, { actor: 'test' })
    }
    // P1 = 真机形状：1 running + 1 wait_review 占槽，2 queued 被挡。
    const run = await makeQueued(store, 'P1', 'run')
    await walk(run.id, 'running')
    const review = await makeQueued(store, 'P1', 'review')
    await walk(review.id, 'running', 'wait_review')
    await makeQueued(store, 'P1', 'q1')
    await makeQueued(store, 'P1', 'q2')
    // P2 = 只有终态：快照必须读成 0，而不是缺字段。
    const done = await makeQueued(store, 'P2', 'done')
    await walk(done.id, 'running', 'wait_review', 'done')

    const posted = []
    const observer = createObserver({
      store,
      host: hostStub,
      post: (payload) => posted.push(payload),
      projectLimit: 3,
      getCommitSubjects: async () => []
    })
    await observer.pollNow()

    const projectOf = (projectId) => posted[0].projects.find((project) => project.id === projectId)
    const [entry] = await store.listSlotOccupancy('P1')
    expect(projectOf('P1').active).toBe(entry.holders.length)
    expect(projectOf('P1').active).toBe(2)
    // 门限侧同一条尺子：projectLimit=2 时 P1 确实领不到，快照也读成满额（2/3 未满是因为这里给 3）。
    expect(await store.claimNextQueued({ projectLimit: 2, globalLimit: 99 })).toBeNull()
    expect(projectOf('P2')).toEqual({
      id: 'P2',
      name: 'P2',
      active: 0,
      activeIncludingQueued: 0,
      limit: 3
    })
    // 含 queued 的活跃总数走 countActive 契约口径，一字未改（P1 = 2 占槽 + 2 queued）。
    expect(projectOf('P1').activeIncludingQueued).toBe((await store.countActive('P1')).active)
    expect(projectOf('P1').activeIncludingQueued).toBe(4)
  })
})

// D83：终端回流没有游标，同一批输出会被连读多轮，落库此前既无幂等键也无记账幂等。
// 这一组钉住三件事的**算术**：同键不重复成行、同轮不重复入账、跨轮照旧累加。
describe('D83 入账幂等：events.dedup_key / creditRunUsage / setEventPayload / 重复行读数', () => {
  it('同一 dedupKey 只落一行，第二次返回首行并标 deduped', async () => {
    const { store } = await makeStore('dedup-key')
    const t = await makeQueued(store, 'P1', 'dup')
    const first = await store.appendEvent(
      t.id,
      'output',
      { text: '同一行输出' },
      { dedupKey: 'r1|out' }
    )
    const second = await store.appendEvent(
      t.id,
      'output',
      { text: '同一行输出' },
      { dedupKey: 'r1|out' }
    )
    expect(first.deduped).toBe(false)
    expect(second.deduped).toBe(true)
    expect(second.id).toBe(first.id)
    expect(second.at).toBe(first.at)
    expect((await store.listEvents(t.id)).filter((e) => e.kind === 'output')).toHaveLength(1)
  })

  it('跨轮同内容（不同 run 前缀）是两条真事件，不被幂等键吞掉', async () => {
    const { store } = await makeStore('dedup-crossrun')
    const t = await makeQueued(store, 'P1', 'cross')
    const r1 = await store.startRun(t.id)
    const r2 = await store.startRun(t.id)
    await store.appendEvent(
      t.id,
      'output',
      { text: 'x' },
      { runId: r1.runId, dedupKey: `${r1.runId}|out` }
    )
    await store.appendEvent(
      t.id,
      'output',
      { text: 'x' },
      { runId: r2.runId, dedupKey: `${r2.runId}|out` }
    )
    const rows = (await store.listEvents(t.id)).filter((e) => e.kind === 'output')
    expect(rows).toHaveLength(2)
    expect(rows.map((r) => r.runId)).toEqual([r1.runId, r2.runId])
  })

  it('不给 dedupKey 的写入形状与旧版逐字相同（存量重复照旧可插，本单不删）', async () => {
    const { store } = await makeStore('dedup-legacy')
    const t = await makeQueued(store, 'P1', 'legacy')
    const a = await store.appendEvent(t.id, 'note', { text: '老口径' }, { runId: null })
    const b = await store.appendEvent(t.id, 'note', { text: '老口径' })
    expect(a.deduped).toBeUndefined()
    expect(b.deduped).toBeUndefined()
    expect(b.id).not.toBe(a.id)
    // 存量靠读数可见、不靠删除：同 (task,kind,payload) 的两行就是读数里的 1 条重复。
    expect(await store.countEventDuplicates()).toMatchObject({ groups: 1, rows: 1, maxCopies: 2 })
  })

  it('creditRunUsage：同一 run 内后到的小值不再入账（真机 T-95 的 13+5 回到 13）', async () => {
    const { store } = await makeStore('credit-same-run')
    const t = await makeQueued(store, 'P1', 'credit')
    await store.transitionTask(t.id, 'running', { actor: 'test' })
    const { runId } = await store.startRun(t.id)
    expect(await store.creditRunUsage(t.id, runId, { turns: 13, tokens: 1300 })).toEqual({
      turns: 13,
      tokens: 1300
    })
    expect(await store.creditRunUsage(t.id, runId, { turns: 5, tokens: 500 })).toEqual({
      turns: 0,
      tokens: 0
    })
    // 高水位只抬不降：更大的观测值补差额，不是再记一次全额。
    expect(await store.creditRunUsage(t.id, runId, { turns: 20 })).toEqual({ turns: 7, tokens: 0 })
    expect(await store.getUsage(t.id)).toEqual({ turns: 20, tokens: 1300 })
  })

  it('creditRunUsage：跨轮续跑每轮各自从 0 起算，账照旧累加（对照 T-18 的 2/2/3 = 7）', async () => {
    const { store } = await makeStore('credit-resume')
    const t = await makeQueued(store, 'P1', 'resume')
    await store.transitionTask(t.id, 'running', { actor: 'test' })
    const r1 = await store.startRun(t.id)
    expect(await store.creditRunUsage(t.id, r1.runId, { turns: 2 })).toEqual({
      turns: 2,
      tokens: 0
    })
    await store.finishRun(r1.runId)
    await store.transitionTask(t.id, 'wait_review', { actor: 'test' })
    await store.transitionTask(t.id, 'queued', { actor: 'test' })
    await store.transitionTask(t.id, 'running', { actor: 'test' })
    const r2 = await store.startRun(t.id)
    expect(await store.creditRunUsage(t.id, r2.runId, { turns: 2 })).toEqual({
      turns: 2,
      tokens: 0
    })
    await store.finishRun(r2.runId)
    await store.transitionTask(t.id, 'wait_review', { actor: 'test' })
    await store.transitionTask(t.id, 'queued', { actor: 'test' })
    await store.transitionTask(t.id, 'running', { actor: 'test' })
    const r3 = await store.startRun(t.id)
    expect(await store.creditRunUsage(t.id, r3.runId, { turns: 3 })).toEqual({
      turns: 3,
      tokens: 0
    })
    // 重复回流的第二轮：三条结果各来一遍，总额不动。
    for (const [runId, turns] of [
      [r1.runId, 2],
      [r2.runId, 2],
      [r3.runId, 3]
    ]) {
      expect(await store.creditRunUsage(t.id, runId, { turns })).toEqual({ turns: 0, tokens: 0 })
    }
    expect((await store.getUsage(t.id)).turns).toBe(7)
  })

  it('setEventPayload：就地补 sessionId，行数与归属不变', async () => {
    const { store } = await makeStore('set-payload')
    const t = await makeQueued(store, 'P1', 'fill')
    const { runId } = await store.startRun(t.id)
    const launched = await store.appendEvent(
      t.id,
      'launched',
      { sessionId: null, paneKey: 'TERM-1' },
      { runId }
    )
    const updated = await store.setEventPayload(t.id, launched.id, {
      sessionId: 'sess-real',
      paneKey: 'TERM-1'
    })
    expect(updated.payload).toEqual({ sessionId: 'sess-real', paneKey: 'TERM-1' })
    expect(updated.id).toBe(launched.id)
    expect(updated.at).toBe(launched.at)
    expect(updated.runId).toBe(runId)
    const rows = (await store.listEvents(t.id)).filter((e) => e.kind === 'launched')
    expect(rows).toHaveLength(1)
    expect(rows[0].payload.sessionId).toBe('sess-real')
    // 别的任务改不到这一行（跨任务越权写）。
    const other = await makeQueued(store, 'P1', 'other')
    expect(await store.setEventPayload(other.id, launched.id, { sessionId: 'x' })).toBeNull()
    expect(await store.setEventPayload(t.id, 999999, { sessionId: 'x' })).toBeNull()
  })

  it('countEventDuplicates：空库读数全 0，重复行数按 (task_id, kind, payload) 逐组多算', async () => {
    const { store } = await makeStore('dup-empty')
    expect(await store.countEventDuplicates()).toEqual({
      groups: 0,
      rows: 0,
      maxCopies: 0,
      total: 0
    })
    const t = await makeQueued(store, 'P1', 'count')
    const other = await makeQueued(store, 'P2', 'count')
    // 建任务自身落的那行 transition 各不同文本，不构成重复组，只进 total。
    const base = await store.countEventDuplicates()
    expect(base).toEqual({ groups: 0, rows: 0, maxCopies: 0, total: 2 })
    // 同一任务上的同内容三行 = 多出来 2 行（口径 Σ n−1，与生产库 659/8778 同一把尺）。
    await store.appendEvent(t.id, 'headless_output', { text: 'l0' })
    await store.appendEvent(t.id, 'headless_output', { text: 'l0' })
    await store.appendEvent(t.id, 'headless_output', { text: 'l0' })
    // 跨任务的同内容不算重复：另一任务上同样的 payload 不进这一组。
    await store.appendEvent(other.id, 'headless_output', { text: 'l0' })
    expect(await store.countEventDuplicates()).toEqual({
      groups: 1,
      rows: base.rows + 2,
      maxCopies: 3,
      total: base.total + 4
    })
  })
})

/**
 * G8 §8.5：creditRunUsage 的「本轮已入账」高水位必须只认**实际观测**，且读改写落在同一条写事务里。
 * 旧实现的两处失真：
 * - 未观测的字段被 `COALESCE(charged_x, 0) + 0` 顺手写成 0 → 「用量未知」在库里变成「已知为 0」；
 * - 增量为 0 就整笔早退 → 首个观测真的是 0 时，这个「已知 0」从来没落过库。
 * charged_* 两列不进 listRuns 的返回面（宿主用不到），只能按真机口径直连读库核对。
 */
describe('G8 §8.5 creditRunUsage 高水位只认观测', () => {
  /** @returns {Promise<{turns: number|null, tokens: number|null}>} 库里的本轮已入账高水位 */
  async function readCharged(path, runId) {
    const raw = new DatabaseSync(path)
    try {
      const row = raw
        .prepare('SELECT charged_turns, charged_tokens FROM runs WHERE run_id = ?')
        .get(runId)
      return {
        turns: row?.charged_turns ?? null,
        tokens: row?.charged_tokens ?? null
      }
    } finally {
      raw.close()
    }
  }

  /** 开一轮可入账的 run（claim 语义的测试替身：running + 新 run 行）。 */
  async function openRun(store, t) {
    await store.transitionTask(t.id, 'running', { actor: 'test' })
    return store.startRun(t.id)
  }

  it('只观测 turns：tokens 保持未知（NULL），不被顺手写成 0', async () => {
    const { store, path } = await makeStore('credit-partial')
    const t = await makeQueued(store, 'P1', 'partial')
    const { runId } = await openRun(store, t)

    expect(await store.creditRunUsage(t.id, runId, { turns: 5 })).toEqual({
      turns: 5,
      tokens: 0
    })

    expect(await readCharged(path, runId)).toEqual({ turns: 5, tokens: null })
    // 之后才观测到 tokens：从「未知」起算，不是从假的 0 起算（结果相同，来源不同）
    expect(await store.creditRunUsage(t.id, runId, { tokens: 800 })).toEqual({
      turns: 0,
      tokens: 800
    })
    expect(await readCharged(path, runId)).toEqual({ turns: 5, tokens: 800 })
    expect(await store.getUsage(t.id)).toEqual({ turns: 5, tokens: 800 })
  })

  it('首个观测是 0 也要落库：已知 0 ≠ 未知，且总额不动', async () => {
    const { store, path } = await makeStore('credit-zero')
    const t = await makeQueued(store, 'P1', 'zero')
    const { runId } = await openRun(store, t)

    expect(await store.creditRunUsage(t.id, runId, { turns: 0, tokens: 0 })).toEqual({
      turns: 0,
      tokens: 0
    })

    // 「本轮真的观测过、观测到 0」是结论，必须与「没观测过」在库里分得开
    expect(await readCharged(path, runId)).toEqual({ turns: 0, tokens: 0 })
    // 总额一个不加：0 没有可加的部分，tasks 的累计值保持「至今没入账」的原样（NULL 不是脏值）
    expect(await store.getUsage(t.id)).toEqual({ turns: null, tokens: null })
    // 已知 0 之后再来更大的观测值：补差额而不是全额（0 已入账这个事实要生效）
    expect(await store.creditRunUsage(t.id, runId, { turns: 3 })).toEqual({ turns: 3, tokens: 0 })
    expect(await readCharged(path, runId)).toEqual({ turns: 3, tokens: 0 })
    expect(await store.getUsage(t.id)).toEqual({ turns: 3, tokens: null })
  })

  it('已知状态一旦建立就不回退：后续只观测别的字段时不抹掉它', async () => {
    const { store, path } = await makeStore('credit-keep-zero')
    const t = await makeQueued(store, 'P1', 'keep')
    const { runId } = await openRun(store, t)
    await store.creditRunUsage(t.id, runId, { turns: 0 })

    await store.creditRunUsage(t.id, runId, { tokens: 120 })
    expect(await readCharged(path, runId)).toEqual({ turns: 0, tokens: 120 })

    // 重复回流（同值）不产生任何写：已知 0 也不会被退回未知
    expect(await store.creditRunUsage(t.id, runId, { turns: 0, tokens: 120 })).toEqual({
      turns: 0,
      tokens: 0
    })
    expect(await readCharged(path, runId)).toEqual({ turns: 0, tokens: 120 })
  })

  it('高水位只抬不降：charged = max(旧, 观测)，降序回流既不记账也不改库', async () => {
    const { store, path } = await makeStore('credit-fall')
    const t = await makeQueued(store, 'P1', 'fall')
    const { runId } = await openRun(store, t)
    await store.creditRunUsage(t.id, runId, { turns: 13, tokens: 1300 })
    const before = await readCharged(path, runId)

    expect(await store.creditRunUsage(t.id, runId, { turns: 5, tokens: 500 })).toEqual({
      turns: 0,
      tokens: 0
    })
    expect(await readCharged(path, runId)).toEqual(before)
    // 升序观测只补差额（不是把观测值再加一遍）
    expect(await store.creditRunUsage(t.id, runId, { turns: 20, tokens: 1300 })).toEqual({
      turns: 7,
      tokens: 0
    })
    expect(await readCharged(path, runId)).toEqual({ turns: 20, tokens: 1300 })
    expect(await store.getUsage(t.id)).toEqual({ turns: 20, tokens: 1300 })
  })

  it('并发同名观测只计一次（读高水位与写回在同一条事务里）', async () => {
    const { store: a, path } = await makeStore('credit-concurrent')
    // 第二个实例指向同一文件＝两个 worker 进程各读各的高水位（claimNextQueued 同款口径）
    const b = trackStore(await createFleetStore(path))
    await b.open()
    const t = await makeQueued(a, 'P1', 'conc')
    await a.transitionTask(t.id, 'running', { actor: 'test' })
    const { runId } = await a.startRun(t.id)

    const results = await Promise.all([
      a.creditRunUsage(t.id, runId, { turns: 10, tokens: 900 }),
      b.creditRunUsage(t.id, runId, { turns: 10, tokens: 900 }),
      a.creditRunUsage(t.id, runId, { turns: 25, tokens: 900 }),
      b.creditRunUsage(t.id, runId, { turns: 25, tokens: 900 })
    ])

    const turnsCredited = results.reduce((sum, r) => sum + r.turns, 0)
    const tokensCredited = results.reduce((sum, r) => sum + r.tokens, 0)
    expect(turnsCredited).toBe(25)
    expect(tokensCredited).toBe(900)
    expect(await readCharged(path, runId)).toEqual({ turns: 25, tokens: 900 })
    expect(await a.getUsage(t.id)).toEqual({ turns: 25, tokens: 900 })
    expect(await b.getUsage(t.id)).toEqual({ turns: 25, tokens: 900 })
  })

  it('run 行不存在（内存替身/收口后回流）：退回增量语义且只传观测到的字段', async () => {
    const { store } = await makeStore('credit-norun')
    const t = await makeQueued(store, 'P1', 'norun')
    await store.transitionTask(t.id, 'running', { actor: 'test' })
    await store.updateUsage(t.id, { turns: 4, tokens: 400 })

    expect(await store.creditRunUsage(t.id, 'run-never-exists', { turns: 6 })).toEqual({
      turns: 6,
      tokens: 0
    })
    // 未观测的 tokens 既不加账也不清零（别的通道记过的值要保留）
    expect(await store.getUsage(t.id)).toEqual({ turns: 10, tokens: 400 })
    // 全未观测（null/脏值）→ 一次写都不发
    expect(await store.creditRunUsage(t.id, 'run-never-exists', { turns: null })).toEqual({
      turns: 0,
      tokens: 0
    })
    expect(await store.getUsage(t.id)).toEqual({ turns: 10, tokens: 400 })
  })
})

describe('FleetStore.mutateKv：单键 KV 原子读改写（PRD §4.5）', () => {
  it('mutator 读原值、返回 write/result；write undefined 不写；抛错回滚', async () => {
    const { store } = await makeStore('mutate-kv')
    expect(
      await store.mutateKv('map', (raw) => ({
        write: { ...(raw ?? {}), a: { v: 1 } },
        result: 'first'
      }))
    ).toBe('first')
    expect(await store.kvGet('map')).toEqual({ a: { v: 1 } })
    expect(
      await store.mutateKv('map', (raw) => ({ result: Object.keys(raw) }))
    ).toEqual(['a'])
    await expect(
      store.mutateKv('map', (raw) => {
        raw.mutated = true
        throw new Error('boom')
      })
    ).rejects.toThrow(/boom/)
    expect(await store.kvGet('map')).toEqual({ a: { v: 1 } })
  })

  it('并发两个连接各加一键：不丢更新（BEGIN IMMEDIATE 串行）', async () => {
    const { store: a, path } = await makeStore('mutate-kv-concurrent')
    const b = trackStore(await createFleetStore(path))
    await b.open()
    await a.kvSet('map', {})
    const upsert = (store, key) =>
      store.mutateKv('map', (raw) => {
        const next = { ...(raw ?? {}), [key]: { v: key } }
        return { write: next, result: Object.keys(next).sort() }
      })
    await Promise.all([upsert(a, 'k1'), upsert(b, 'k2'), upsert(a, 'k3'), upsert(b, 'k4')])
    expect(await a.kvGet('map')).toEqual({
      k1: { v: 'k1' },
      k2: { v: 'k2' },
      k3: { v: 'k3' },
      k4: { v: 'k4' }
    })
  })
})
