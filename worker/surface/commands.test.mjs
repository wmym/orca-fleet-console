// F-506 命令 handler 的回归测试：全部走注入的假 call / 假 orca，不发真 host call。
// 每条命令的映射（editor.open 参数、createTask 透传、cleanup 的 message/path、列表文案、
// 未知命令抛错带 code）都硬编码期望值，revert commands.mjs 任何一条都会红。
import { describe, expect, it, vi } from 'vitest'

import {
  BOARD_STUB_AUDIT_KIND,
  DEFAULT_BOARD_PATH,
  FLEET_COMMANDS,
  createSurfaceCommands
} from './commands.mjs'

function deps({ call, storage = null, snapshot, rows, fs, store, tally } = {}) {
  const created = []
  const commands = new Map()
  const orca = {
    commands: { register: vi.fn((id, handler) => commands.set(id, handler)) },
    storage: storage ?? undefined
  }
  const cleanup =
    rows !== undefined
      ? {
          async hintFor(taskId) {
            return rows.get(taskId) ?? null
          },
          async list() {
            const items = [...rows.values()]
            return { count: items.length, items, ...tally }
          }
        }
      : {
          async hintFor() {
            return null
          },
          async list() {
            return { count: 0, items: [] }
          }
        }
  const surface = createSurfaceCommands({
    orca,
    call,
    store: store ?? {},
    observer: {
      async snapshot() {
        return snapshot ?? { revision: 0, tasks: [], projects: [] }
      }
    },
    taskActions: {
      async createTask(input) {
        created.push(input)
        return { taskId: 'T-9' }
      }
    },
    cleanup,
    ...(fs === undefined ? {} : { fs })
  })
  return { surface, orca, commands, created }
}

// D63 的宿主事实：editor.open 只校「path 相对且落在工作区内」，文件不存在也回 {opened:true}，
// 所以旧实现把「没抛异常」抄成 ok:true（真机帧 host-frame-d63-enoent.png：插件 ok:true、宿主弹
// ENOENT）。下面每个桩都给 catalog + fs 探针，让「存在 / 不存在 / 探测坏了」三态可分。
const MAIN = {
  id: 'w-main',
  kind: 'worktree',
  name: 'orca-fleet-console',
  project: 'orca-fleet-console',
  projectId: 'p-1',
  path: 'D:/project/orca-fleet-console',
  branch: 'feat/fleet-console',
  hostId: 'local'
}
const TASK = {
  id: 'w-task',
  kind: 'worktree',
  name: 'agent-T-119',
  project: 'orca-fleet-console',
  projectId: 'p-1',
  path: 'D:/project/orca-fleet-console/agent-T-119',
  branch: 'fleet-agent/agent-T-119',
  hostId: 'local'
}
const CATALOG = { workspaces: [MAIN, TASK] }
const MAIN_FLEET = 'D:/project/orca-fleet-console/fleet.fleet'

/**
 * @param {{ catalog?: unknown, focus?: string|null, open?: () => unknown, storage?: object,
 *   exists?: string[], probeBroken?: boolean, noProbe?: boolean, projects?: unknown,
 *   store?: object, writable?: boolean, writeCode?: string, race?: boolean,
 *   fails?: Record<string, string> }} spec
 *   `exists` = 探针判定「在」的绝对路径全集；`probeBroken` = 探测通道本身坏（非 ENOENT）；
 *   `noProbe` = 连 stat 都没有；`projects` = project.list 的返回体（默认 `{}` = 宿主没这个方法，
 *   于是兜底链报「无从解析」，既有「没有活动工作区」用例的语义原样保留）；
 *   `writable` = 给 fs 桩补 writeFile 通道（F-704 存根）。**默认不给**：生产走 node:fs/promises
 *   一定有 writeFile，而既有 D63 用例钉的是「没有写入通道时的降级」，加了就会串味。
 *   `writeCode` = 写入失败的 errno；`race` = 首次探测说没有、之后都说有（探针与落笔之间别人建好了）；
 *   `fails` = 指定 host method 直接抛错。
 */
function board(spec = {}) {
  const {
    catalog = CATALOG,
    focus = 'w-task',
    open = () => ({ opened: true }),
    exists = [],
    probeBroken = false,
    noProbe = false,
    projects = {}
  } = spec
  const calls = []
  const call = vi.fn(async (method, params) => {
    calls.push([method, params])
    if (spec.fails?.[method] !== undefined) throw new Error(spec.fails[method])
    if (method === 'workspace.list') return catalog
    if (method === 'project.list') return projects
    if (method === 'workspace.readContext') {
      return focus === null
        ? null
        : { workspaceId: focus, branch: 'x', displayName: 'x', terminals: [] }
    }
    if (method === 'editor.open') return open()
    return {}
  })
  const created = new Set()
  const writes = []
  const firstStat = new Set()
  const enoent = (target) => {
    const error = new Error(`ENOENT: no such file or directory, stat '${target}'`)
    error.code = 'ENOENT'
    return error
  }
  let fs
  if (noProbe) fs = {}
  else if (probeBroken)
    fs = {
      async stat() {
        const error = new Error('EACCES: permission denied')
        error.code = 'EACCES'
        throw error
      }
    }
  else {
    fs = {
      async stat(target) {
        const raced = spec.race === true && firstStat.has(target)
        firstStat.add(target)
        if (!raced && !exists.includes(target) && !created.has(target)) throw enoent(target)
        return { isDirectory: () => false }
      }
    }
    if (spec.writable === true) {
      fs.writeFile = async (target, data, options) => {
        writes.push({ target, data, options })
        const code =
          spec.writeCode ?? (exists.includes(target) || created.has(target) ? 'EEXIST' : null)
        if (code !== null && code !== undefined) {
          const error = new Error(`${code}: ${target}`)
          error.code = code
          throw error
        }
        // writeNoop = 写入调用自己说成功了，但文件在 fs 里就是不出现（网络盘 / 沙箱拦截那一类）。
        if (spec.writeNoop !== true) created.add(target)
      }
    }
  }
  const surface = deps({
    call,
    storage: spec.storage ?? null,
    fs,
    store: spec.store ?? {}
  }).surface
  const methods = () => calls.map(([method]) => method)
  return { surface, call, calls, methods, writes, created }
}

describe('fleet.openBoard（D63：成功之前必须核验文件存在）', () => {
  it('(a) 宿主不抛异常但文件不存在 → 不许回 ok:true，且一次 editor.open 都不发', async () => {
    const { surface, methods } = board({ exists: [] })
    const error = await surface
      .run(FLEET_COMMANDS.openBoard, { workspaceId: 'w-main' })
      .then(() => null)
      .catch((cause) => cause)
    expect(error).toBeInstanceOf(Error)
    expect(error.code).toBe('board_missing')
    expect(methods()).not.toContain('editor.open')
    expect(error.message).toContain('确认不存在')
    expect(error.message).toContain('D:/project/orca-fleet-console/fleet.fleet')
    // D：默认锚点在没有 fleet.fleet 的仓库上必然失败——文案必须指路，而不是留个 ok:true。
    expect(error.message).toContain('新建一个 .fleet 入口')
    expect(error.message).toContain('acceptance/board.fleet')
  })

  it('(b) 文件存在 → 正常成功，文案带解析出的绝对路径 + 工作区别名', async () => {
    const { surface, calls } = board({ exists: ['D:/project/orca-fleet-console/board.fleet'] })
    const out = await surface.run(FLEET_COMMANDS.openBoard, {
      workspaceId: 'w-main',
      path: 'board.fleet'
    })
    expect(out).toMatchObject({ ok: true, command: 'fleet.openBoard' })
    expect(out.message).toContain('D:/project/orca-fleet-console/board.fleet')
    expect(out.message).toContain('工作区 orca-fleet-console')
    expect(out.message).not.toContain('任务工作树')
    expect(calls.find(([method]) => method === 'editor.open')[1]).toEqual({
      workspaceId: 'w-main',
      path: 'board.fleet'
    })
  })

  it('(c) 隐式锚点落在 agent-T-* 任务工作树 → 改锚到项目主工作区，并在文案里点名', async () => {
    const { surface, calls } = board({
      focus: 'w-task',
      exists: ['D:/project/orca-fleet-console/fleet.fleet']
    })
    const out = await surface.run(FLEET_COMMANDS.openBoard)
    expect(out.ok).toBe(true)
    expect(out.message).toContain('D:/project/orca-fleet-console/fleet.fleet')
    expect(out.message).toContain('已按「项目主工作区优先」改锚')
    expect(out.message).toContain('agent-T-119')
    expect(calls.find(([method]) => method === 'editor.open')[1].workspaceId).toBe('w-main')
  })

  it('(d) 只能落到任务工作树（主工作区没有该文件）→ 兜底成功，但文案点名任务工作树', async () => {
    const { surface, calls } = board({
      focus: 'w-task',
      exists: ['D:/project/orca-fleet-console/agent-T-119/board.fleet']
    })
    const out = await surface.run(FLEET_COMMANDS.openBoard, { path: 'board.fleet' })
    expect(out.ok).toBe(true)
    expect(out.message).toContain('D:/project/orca-fleet-console/agent-T-119/board.fleet')
    expect(out.message).toContain('不是项目主工作区')
    expect(calls.filter(([method]) => method === 'editor.open')).toEqual([
      ['editor.open', { workspaceId: 'w-task', path: 'board.fleet' }]
    ])
  })

  it('(e) 显式 args.workspaceId 是调用方意图 → 不改锚，只在文案点名它是任务工作树', async () => {
    const { surface, calls } = board({
      exists: ['D:/project/orca-fleet-console/agent-T-119/fleet.fleet']
    })
    const out = await surface.run(FLEET_COMMANDS.openBoard, { workspaceId: 'w-task' })
    expect(out.ok).toBe(true)
    expect(out.message).toContain('任务工作树（agent-T-119）')
    expect(out.message).not.toContain('改锚')
    expect(calls.find(([method]) => method === 'editor.open')[1].workspaceId).toBe('w-task')
  })

  it('(f) 探测通道本身坏了 → 未核验的成功（D76 起不再抛错），与「确认不存在」仍可区分', async () => {
    // D76 行为变更：这条**以前**断言 `error.code === 'board_unverified'`。探测通道坏了只说明
    // 插件看不见，不说明打开失败——宿主接住了 editor.open 就是成功了，差别改用返回值表达。
    const broken = board({ probeBroken: true })
    const out = await broken.surface.run(FLEET_COMMANDS.openBoard, { workspaceId: 'w-main' })
    expect(out).toMatchObject({ ok: true, unverified: true, command: 'fleet.openBoard' })
    expect(out.note).toContain('EACCES')
    expect(out.message).toContain('无从核验')
    expect(out.message).not.toContain('确认不存在')
    // 无从判断时不把探测错误冒成文件错误：打开请求仍发给宿主，核验与否由返回值明说。
    expect(broken.methods()).toContain('editor.open')

    const missing = board({ exists: [] })
    const missingError = await missing.surface
      .run(FLEET_COMMANDS.openBoard, { workspaceId: 'w-main' })
      .then(() => null)
      .catch((cause) => cause)
    expect(missingError.code).toBe('board_missing')
    expect(missingError.message).not.toContain('无从核验')
    // 两档互不冒充：一个 return 一个 throw，显示层不可能把它们读成同一件事。
    expect(out.unverified).toBe(true)
  })

  it('工作区在别的宿主（ssh:/runtime:）：本机 fs 看不见 → 不谎称不存在，也不谎称失败', async () => {
    const remote = { ...MAIN, id: 'w-ssh', hostId: 'ssh:box', path: '/home/u/proj' }
    const { surface, methods } = board({
      catalog: { workspaces: [remote] },
      exists: []
    })
    const out = await surface.run(FLEET_COMMANDS.openBoard, {
      workspaceId: 'w-ssh',
      path: 'board.fleet'
    })
    expect(out).toMatchObject({ ok: true, unverified: true })
    expect(out.note).toContain('ssh:box')
    expect(out.message).not.toContain('确认不存在')
    expect(methods()).toContain('editor.open')
  })

  it('storage 兜底：boardWorkspaceId / boardPath 优先于 readContext/默认', async () => {
    const storage = {
      async get(key) {
        return key === 'boardWorkspaceId' ? 'w-main' : key === 'boardPath' ? 'docs/map.fleet' : null
      }
    }
    const { surface, calls, methods } = board({
      storage,
      exists: ['D:/project/orca-fleet-console/docs/map.fleet']
    })
    const out = await surface.run(FLEET_COMMANDS.openBoard)
    expect(out.message).toContain('D:/project/orca-fleet-console/docs/map.fleet')
    expect(methods()).not.toContain('workspace.readContext')
    expect(calls.find(([method]) => method === 'editor.open')[1]).toEqual({
      workspaceId: 'w-main',
      path: 'docs/map.fleet'
    })
  })

  it('越界 path（绝对/含 ..）不在插件侧下结论，交给宿主那句现成的好文案', async () => {
    const absolute = board({
      probeBroken: false,
      exists: [],
      open: () => {
        throw new Error('path must be relative and inside the workspace')
      }
    })
    await expect(
      absolute.surface.run(FLEET_COMMANDS.openBoard, {
        workspaceId: 'w-main',
        path: 'D:/project/orca-fleet-console/fleet.fleet'
      })
    ).rejects.toThrow('fleet.openBoard: 打开失败——path must be relative and inside the workspace')
    expect(absolute.methods()).toContain('editor.open')

    const traversal = board({
      open: () => {
        throw new Error('path must be relative and inside the workspace')
      }
    })
    await expect(
      traversal.surface.run(FLEET_COMMANDS.openBoard, { workspaceId: 'w-main', path: '../x.fleet' })
    ).rejects.toMatchObject({ message: expect.stringContaining('打开失败') })
  })

  it('没有活动工作区 → invalid_params「没有活动工作区」（面板失败行的来源）', async () => {
    const { surface } = board({ focus: null })
    await expect(surface.run(FLEET_COMMANDS.openBoard)).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('没有活动工作区')
    })
  })

  it('editor.open 失败 → 包装成人话错误（提示新建 .fleet 文件）', async () => {
    const { surface } = board({
      catalog: null,
      open: () => {
        throw new Error('This window does not list w-1.')
      }
    })
    await expect(surface.run(FLEET_COMMANDS.openBoard)).rejects.toThrow(
      `fleet.openBoard: 打开失败——This window does not list w-1.（确认工作区里有 ${DEFAULT_BOARD_PATH}，没有就先新建一个 .fleet 文件）`
    )
  })
})

// D76：探针三态 × 本机/远端宿主 = 6 格（外加一格「本机但没有探测通道」），每格钉死返回值落在
// 哪一档。三档必须让显示层只靠返回值就分得清：已核验成功 / 未核验成功 / 失败。
describe('fleet.openBoard 的三档返回（D76：不确定不等于失败，也不等于已核验）', () => {
  const REMOTE = { ...MAIN, id: 'w-ssh', hostId: 'ssh:box', path: '/home/u/proj' }
  const REMOTE_ABS = '/home/u/proj/board.fleet'
  const LOCAL_ABS = 'D:/project/orca-fleet-console/board.fleet'
  /** tier: verified=已核验成功 | unverified=未核验成功 | missing=失败（抛 board_missing） */
  const CELLS = [
    {
      name: '本机 × 探针说在 → 已核验成功',
      spec: { catalog: { workspaces: [MAIN] }, exists: [LOCAL_ABS] },
      args: { workspaceId: 'w-main', path: 'board.fleet' },
      tier: 'verified'
    },
    {
      name: '本机 × 探针说 ENOENT → 失败 board_missing',
      spec: { catalog: { workspaces: [MAIN] }, exists: [] },
      args: { workspaceId: 'w-main', path: 'board.fleet' },
      tier: 'missing'
    },
    {
      name: '本机 × 探测通道坏了(EACCES) → 未核验成功',
      spec: { catalog: { workspaces: [MAIN] }, probeBroken: true },
      args: { workspaceId: 'w-main', path: 'board.fleet' },
      tier: 'unverified'
    },
    {
      name: '本机 × 连 stat 都没有 → 未核验成功',
      spec: { catalog: { workspaces: [MAIN] }, noProbe: true },
      args: { workspaceId: 'w-main', path: 'board.fleet' },
      tier: 'unverified'
    },
    {
      name: '远端 × 本机 fs 恰好说在 → 未核验成功（不许冒成已核验）',
      spec: { catalog: { workspaces: [REMOTE] }, exists: [REMOTE_ABS] },
      args: { workspaceId: 'w-ssh', path: 'board.fleet' },
      tier: 'unverified'
    },
    {
      name: '远端 × 本机 fs 恰好说 ENOENT → 未核验成功（不许冒成不存在）',
      spec: { catalog: { workspaces: [REMOTE] }, exists: [] },
      args: { workspaceId: 'w-ssh', path: 'board.fleet' },
      tier: 'unverified'
    },
    {
      name: '远端 × 探测通道坏了 → 未核验成功',
      spec: { catalog: { workspaces: [REMOTE] }, probeBroken: true },
      args: { workspaceId: 'w-ssh', path: 'board.fleet' },
      tier: 'unverified'
    }
  ]

  for (const cell of CELLS) {
    it(cell.name, async () => {
      const { surface, methods } = board(cell.spec)
      const run = surface.run(FLEET_COMMANDS.openBoard, cell.args)
      const out = await run.then(
        (value) => ({ value, error: null }),
        (error) => ({ value: null, error })
      )
      // 远端宿主的打开请求必须照发出去——报成失败也不能让面板「其实已经切了」这件事消失。
      if (cell.tier !== 'missing') expect(methods()).toContain('editor.open')

      if (cell.tier === 'missing') {
        expect(out.value).toBeNull()
        expect(out.error.code).toBe('board_missing')
        return
      }
      // D76 的核心行为变更：unknown 分支不再抛错。
      expect(out.error).toBeNull()
      expect(out.value).toMatchObject({ ok: true, command: 'fleet.openBoard' })
      if (cell.tier === 'verified') {
        expect(out.value).not.toHaveProperty('unverified')
        expect(out.value).not.toHaveProperty('note')
        expect(out.value.message).toContain(LOCAL_ABS + '（工作区 orca-fleet-console')
        return
      }
      expect(out.value.unverified).toBe(true)
      expect(out.value.note).toContain('宿主已接手打开，插件无法核验文件是否存在')
      expect(out.value.message).toContain('无从核验')
      expect(out.value.message).not.toContain('确认不存在')
    })
  }

  it('三档返回值互不相同，显示层只看返回值就能分开', async () => {
    const verified = await board({
      catalog: { workspaces: [MAIN] },
      exists: [LOCAL_ABS]
    }).surface.run(FLEET_COMMANDS.openBoard, { workspaceId: 'w-main', path: 'board.fleet' })
    const unverified = await board({
      catalog: { workspaces: [MAIN] },
      probeBroken: true
    }).surface.run(FLEET_COMMANDS.openBoard, { workspaceId: 'w-main', path: 'board.fleet' })
    expect([verified.ok, verified.unverified]).toEqual([true, undefined])
    expect([unverified.ok, unverified.unverified]).toEqual([true, true])
    const failed = await board({ catalog: { workspaces: [MAIN] }, exists: [] })
      .surface.run(FLEET_COMMANDS.openBoard, { workspaceId: 'w-main', path: 'board.fleet' })
      .then(() => null)
      .catch((cause) => cause)
    expect(failed).toBeInstanceOf(Error)
  })

  it('未核验时宿主自己拒绝打开 → 仍抛错，绝不回 unverified 的成功（面板确实没切）', async () => {
    const { surface, methods } = board({
      catalog: { workspaces: [MAIN] },
      probeBroken: true,
      open: () => {
        throw new Error('host says no')
      }
    })
    const error = await surface
      .run(FLEET_COMMANDS.openBoard, { workspaceId: 'w-main', path: 'board.fleet' })
      .then(() => null)
      .catch((cause) => cause)
    expect(error).toBeInstanceOf(Error)
    expect(error.message).toContain('打开失败——host says no')
    expect(methods()).toContain('editor.open')
  })
})

// F-704：开板入口脱钩「必须先聚焦在某个项目里」。锚点解析链 args → storage('boardWorkspaceId')
// → readContext 焦点 → 兜底链（project.list → 选项目 → 该项目主工作区 → workspace.open），
// 前三档任一命中时**一次 project.list 都不发、绝不动用户窗口状态**——workspace.open 是副作用，
// 只允许挂在显式命令上。这里用 p-2 的项目做兜底目标，确保选出来的是「最近活跃任务所属项目」，
// 而不是 project.list 的首项（p-1）或任务工作树（CATALOG_MULTI 里故意把 w-other-task 排在前面）。
describe('fleet.openBoard 的兜底锚点链（F-704）', () => {
  const OTHER = {
    id: 'w-other',
    kind: 'worktree',
    name: 'other-repo',
    project: 'other-repo',
    projectId: 'p-2',
    path: 'D:/project/other-repo',
    branch: 'main',
    hostId: 'local'
  }
  const OTHER_TASK = {
    ...OTHER,
    id: 'w-other-task',
    name: 'agent-T-5',
    path: 'D:/project/other-repo/agent-T-5',
    branch: 'fleet-agent/agent-T-5'
  }
  const CATALOG_MULTI = { workspaces: [MAIN, TASK, OTHER_TASK, OTHER] }
  const PROJECTS = {
    projects: [
      { id: 'p-1', name: 'orca-fleet-console', kind: 'git', hostId: 'local', path: MAIN.path },
      { id: 'p-2', name: 'other-repo', kind: 'git', hostId: 'local', path: OTHER.path }
    ]
  }
  const OTHER_FLEET = 'D:/project/other-repo/fleet.fleet'
  const storeWith = (...tasks) => ({
    async listTasks() {
      return tasks
    }
  })
  /** 兜底命中后的公共断言：开的是解析出的绝对路径，且 workspace.open 只发一次、带对 id。 */
  const expectAnchoredOn = (calls, workspaceId, abs) => {
    expect(calls.filter(([method]) => method === 'workspace.open')).toEqual([
      ['workspace.open', { workspaceId }]
    ])
    expect(calls.find(([method]) => method === 'editor.open')[1]).toEqual({
      workspaceId,
      path: DEFAULT_BOARD_PATH
    })
    expect(calls.filter(([method]) => method === 'project.list')).toHaveLength(1)
    return abs
  }

  it('档一命中：storage 有 boardWorkspaceId → 不进兜底，project.list / workspace.open 一次都不发', async () => {
    const storage = {
      async get(key) {
        return key === 'boardWorkspaceId' ? 'w-main' : null
      }
    }
    const { surface, methods, out } = await anchored({ storage, exists: [MAIN_FLEET] })
    expect(out.message).toContain(MAIN_FLEET)
    expect(out.message).not.toContain('兜底')
    expect(methods()).not.toContain('project.list')
    expect(methods()).not.toContain('workspace.open')
    expect(methods()).not.toContain('workspace.readContext')
  })

  it('档二命中：readContext 焦点有工作区 → 走既有链，同样不碰兜底', async () => {
    const { methods, out } = await anchored({
      focus: 'w-main',
      projects: PROJECTS,
      exists: [MAIN_FLEET]
    })
    expect(out.message).toContain(MAIN_FLEET)
    expect(methods()).toContain('workspace.readContext')
    expect(methods()).not.toContain('project.list')
    expect(methods()).not.toContain('workspace.open')
  })

  it('档三命中：显式 args.workspaceId 优先于一切，也不动窗口状态', async () => {
    const { calls, methods, out } = await anchored({
      catalog: CATALOG_MULTI,
      projects: PROJECTS,
      exists: [OTHER_FLEET],
      args: { workspaceId: 'w-other' }
    })
    expect(out.message).toContain(OTHER_FLEET)
    expect(calls.find(([method]) => method === 'editor.open')[1].workspaceId).toBe('w-other')
    expect(methods()).not.toContain('project.list')
    expect(methods()).not.toContain('workspace.open')
  })

  it('兜底命中：三档全空 → 选最近活跃任务所属项目的主工作区，workspace.open 后照旧核验再打开', async () => {
    const { calls, out } = await anchored({
      focus: null,
      projects: PROJECTS,
      catalog: CATALOG_MULTI,
      store: storeWith({ taskId: 'T-147', projectId: 'p-2', status: 'running' }),
      exists: [OTHER_FLEET]
    })
    expect(out.ok).toBe(true)
    expect(out).not.toHaveProperty('unverified')
    expect(out.message).toContain(expectAnchoredOn(calls, 'w-other', OTHER_FLEET))
    // 锚点选择可解释：点名「为什么是它」，也点名它来自主动窗口状态的兜底档。
    expect(out.message).toContain('锚点由兜底链选出')
    expect(out.message).toContain('最近活跃任务所属项目「other-repo」')
    expect(out.message).toContain('已把它切到前台')
  })

  it('兜底档二：库里读不到活跃任务 → 退到 project.list 首项（文案点名是第几项）', async () => {
    const { calls, out } = await anchored({
      focus: null,
      projects: PROJECTS,
      catalog: CATALOG_MULTI,
      exists: [MAIN_FLEET]
    })
    expect(calls.find(([method]) => method === 'editor.open')[1].workspaceId).toBe('w-main')
    expect(out.message).toContain('project.list 第 1 项「orca-fleet-console」')
    expect(out.message).not.toContain('最近活跃任务')
  })

  it('兜底只认存得活的项目：最近任务所属项目已不在 project.list 里 → 不拿它当门', async () => {
    const { calls, out } = await anchored({
      focus: null,
      projects: PROJECTS,
      catalog: CATALOG_MULTI,
      store: storeWith({ taskId: 'T-999', projectId: 'p-deleted', status: 'running' }),
      exists: [MAIN_FLEET]
    })
    expect(calls.find(([method]) => method === 'editor.open')[1].workspaceId).toBe('w-main')
    expect(out.message).toContain('project.list 第 1 项')
  })

  it('兜底跳过名下解析不出工作区的项目，并在文案里点名跳过了几个', async () => {
    const { calls, out } = await anchored({
      focus: null,
      projects: PROJECTS,
      catalog: { workspaces: [MAIN, TASK] },
      store: storeWith({ taskId: 'T-147', projectId: 'p-2', status: 'queued' }),
      exists: [MAIN_FLEET]
    })
    expect(calls.find(([method]) => method === 'editor.open')[1].workspaceId).toBe('w-main')
    expect(out.message).toContain('已跳过 1 个名下解析不出工作区的项目（p-2）')
  })

  it('零项目：仍然报错，但文案点名怎么解（建项目 / 显式传 {workspaceId, path}），且一次 workspace.open 都不发', async () => {
    const { surface, methods } = board({ focus: null, projects: { projects: [] } })
    const error = await surface
      .run(FLEET_COMMANDS.openBoard)
      .then(() => null)
      .catch((cause) => cause)
    expect(error.code).toBe('invalid_params')
    expect(error.message).toContain('没有活动工作区')
    expect(error.message).toContain('一个项目都没有')
    expect(error.message).toContain('先添加项目')
    expect(error.message).toContain('{workspaceId, path}')
    expect(methods()).not.toContain('workspace.open')
    expect(methods()).not.toContain('editor.open')
  })

  it('project.list 没答话 ≠ 零项目：旧宿主 / 抛错都报「无从解析」，不许把人赶去建已有的项目', async () => {
    const stale = board({ focus: null, projects: {} })
    const staleError = await stale.surface.run(FLEET_COMMANDS.openBoard).catch((cause) => cause)
    expect(staleError.code).toBe('invalid_params')
    expect(staleError.message).toContain('没有活动工作区')
    expect(staleError.message).toContain('project.list 没有答话')
    expect(staleError.message).not.toContain('一个项目都没有')

    const denied = board({ focus: null, fails: { 'project.list': 'workspace:read not granted' } })
    const deniedError = await denied.surface.run(FLEET_COMMANDS.openBoard).catch((cause) => cause)
    expect(deniedError.message).toContain('project.list 没有答话')
    expect(deniedError.message).not.toContain('一个项目都没有')
  })

  it('workspace.open 没成 → 文案点名「切前台没成」，打开请求照发（不把没做到的一步瞒过去）', async () => {
    const { calls, out } = await anchored({
      focus: null,
      projects: PROJECTS,
      catalog: CATALOG_MULTI,
      store: storeWith({ taskId: 'T-147', projectId: 'p-2', status: 'running' }),
      exists: [OTHER_FLEET],
      fails: { 'workspace.open': 'This window cannot show w-other.' }
    })
    expect(out.ok).toBe(true)
    expect(out.message).toContain('切前台没成（This window cannot show w-other.）')
    expect(out.message).not.toContain('已把它切到前台')
    expect(calls.find(([method]) => method === 'editor.open')[1].workspaceId).toBe('w-other')
  })

  it('有项目但一个工作区都没有 → 报的是「给项目建工作区」，不是「去建项目」', async () => {
    const { surface, methods } = board({
      focus: null,
      projects: PROJECTS,
      catalog: { workspaces: [] }
    })
    const error = await surface
      .run(FLEET_COMMANDS.openBoard)
      .then(() => null)
      .catch((cause) => cause)
    expect(error.code).toBe('invalid_params')
    expect(error.message).toContain('没有活动工作区')
    expect(error.message).toContain('2 个项目在 workspace.list 里都还没有工作区')
    expect(error.message).toContain('先给任意一个项目建一个工作区/工作树')
    expect(error.message).toContain('{workspaceId, path}')
    expect(error.message).not.toContain('一个项目都没有')
    expect(methods()).not.toContain('workspace.open')
    expect(methods()).not.toContain('editor.open')
  })

  // 这一条与上一条同一档（workspace.list 正常答话），只是答的是**别的项目**的行：目录在场、可用行
  // 挑不出来，旧文案的适用面就此钉死，兜底链坏掉那一档不许把它抢过去（见下一条）。
  it('workspace.list 答了话、可用行却都属于别的项目 → 仍旧是「建工作区」那一档的文案', async () => {
    const { surface, methods } = board({
      focus: null,
      projects: PROJECTS,
      catalog: {
        workspaces: [{ ...OTHER, id: 'w-elsewhere', projectId: 'p-9', project: 'unrelated-repo' }]
      }
    })
    const error = await surface
      .run(FLEET_COMMANDS.openBoard)
      .then(() => null)
      .catch((cause) => cause)
    expect(error.code).toBe('invalid_params')
    expect(error.message).toContain('2 个项目在 workspace.list 里都还没有工作区')
    expect(error.message).not.toContain('没有答话')
    expect(methods()).not.toContain('workspace.open')
    expect(methods()).not.toContain('editor.open')
  })

  // catalog === null（探测坏了）与「答了话但挑不出可用行」是两件事：前者插件**看不见**，后者它
  // **确认没有**。把前者报成后者就是 D63/D76 反复禁止的误报——一句撒谎的文案，外加把人赶去建一个
  // 本来就存在的工作区。两种坏法（抛错 / 形状不对）都必须落在新档上。
  it('workspace.list 没答话 ≠ 项目都没工作区：抛错与形状不对都报「探测坏了」，不许指路去建工作区', async () => {
    const broken = [
      board({
        focus: null,
        projects: PROJECTS,
        fails: { 'workspace.list': 'workspace:read not granted' }
      }),
      board({ focus: null, projects: PROJECTS, catalog: { workspaces: 'not-an-array' } })
    ]
    for (const { surface, methods } of broken) {
      const error = await surface
        .run(FLEET_COMMANDS.openBoard)
        .then(() => null)
        .catch((cause) => cause)
      expect(error.code).toBe('invalid_params')
      // 面板失败行按旧关键词匹配，这一条必须留在新文案里。
      expect(error.message).toContain('没有活动工作区')
      expect(error.message).toContain('workspace.list 没有答话')
      // 断言撒谎的两句没串进来：看不见 ≠ 没有，也不许教人去建一个可能在场的工作区。
      expect(error.message).not.toContain('都还没有工作区')
      expect(error.message).not.toContain('建一个工作区')
      expect(error.message).toContain('{workspaceId, path}')
      expect(methods()).not.toContain('workspace.open')
      expect(methods()).not.toContain('editor.open')
    }
  })

  it('护栏：兜底只挂显式开板——列表命令一次 project.list / workspace.open 都不发', async () => {
    const { surface, methods } = board({ focus: null, projects: PROJECTS })
    await expect(surface.run(FLEET_COMMANDS.showRunning)).resolves.toMatchObject({ ok: true })
    await expect(surface.run(FLEET_COMMANDS.showAttention)).resolves.toMatchObject({ ok: true })
    expect(methods()).not.toContain('project.list')
    expect(methods()).not.toContain('workspace.open')
  })

  /** 跑一次开板并把返回值一起交出去（兜底链的断言几乎都要看 message + calls）。 */
  async function anchored({ args, ...spec }) {
    const { surface, calls, methods, writes } = board(spec)
    const run = surface.run(FLEET_COMMANDS.openBoard, args)
    const value = await run.then(
      (result) => result,
      (error) => error
    )
    return { surface, calls, methods, writes, out: value }
  }
})

// F-704 另一半：核验为 missing 且目标在本机可写工作区时，代建一个空 .fleet 入口再核验一次。
// 写用户仓库是有后果的动作，所以三条硬账要落在返回值/审计里：只在**确认** missing 时建（unknown
// 不建）、远端宿主不建（跨机 fs 不可达）、建了就记 board.stub_created，没建成不许冒记。
describe('fleet.openBoard 的存根代建（F-704）', () => {
  const audited = () => {
    const audits = []
    return {
      audits,
      store: {
        async appendAudit(kind, detail) {
          audits.push({ kind, detail })
        }
      }
    }
  }

  it('建得成：空文件 + wx 独占创建 + board.stub_created 审计 + 再核验一次 → 已核验成功', async () => {
    const { audits, store } = audited()
    const { surface, writes, calls } = board({
      exists: [],
      writable: true,
      store
    })
    const out = await surface.run(FLEET_COMMANDS.openBoard, { workspaceId: 'w-main' })
    expect(out.ok).toBe(true)
    expect(out).not.toHaveProperty('unverified')
    expect(writes).toEqual([
      { target: MAIN_FLEET, data: '', options: { flag: 'wx' } } // 空内容：看板不读它，只当 customEditor 入口
    ])
    expect(audits.map((entry) => entry.kind)).toEqual([BOARD_STUB_AUDIT_KIND])
    expect(audits[0].detail).toMatchObject({
      workspaceId: 'w-main',
      workspace: 'orca-fleet-console',
      anchor: 'args',
      path: DEFAULT_BOARD_PATH,
      abs: MAIN_FLEET
    })
    expect(out.message).toContain(`插件已代建空入口文件 ${MAIN_FLEET}`)
    expect(out.message).toContain(BOARD_STUB_AUDIT_KIND)
    expect(calls.filter(([method]) => method === 'editor.open')).toEqual([
      ['editor.open', { workspaceId: 'w-main', path: DEFAULT_BOARD_PATH }]
    ])
  })

  it('storage 锚点建存根时，审计里的 anchor 记的是真实档位（不是硬编码 args）', async () => {
    const { audits, store } = audited()
    const storage = {
      async get(key) {
        return key === 'boardWorkspaceId' ? 'w-main' : null
      }
    }
    const surface = board({ exists: [], writable: true, store, storage }).surface
    await expect(surface.run(FLEET_COMMANDS.openBoard)).resolves.toMatchObject({ ok: true })
    expect(audits[0].detail.anchor).toBe('storage')
  })

  it('只读工作区（EROFS）→ 保持 board_missing，文案点名只读并给出可执行的下一步，且不发 editor.open、不记审计', async () => {
    const { audits, store } = audited()
    const { surface, methods } = board({
      exists: [],
      writable: true,
      writeCode: 'EROFS',
      store
    })
    const error = await surface
      .run(FLEET_COMMANDS.openBoard, { workspaceId: 'w-main' })
      .then(() => null)
      .catch((cause) => cause)
    expect(error.code).toBe('board_missing')
    expect(error.message).toContain('插件试着代建也没成')
    expect(error.message).toContain('只读或权限不足（EROFS）')
    expect(error.message).toContain('新建一个 .fleet 入口')
    expect(error.message).toContain('acceptance/board.fleet')
    expect(error.message).toContain('{workspaceId, path}')
    expect(methods()).not.toContain('editor.open')
    expect(audits).toEqual([])
  })

  it('探针与落笔之间别人建好了（EEXIST）→ 算成功但不冒领：一次审计都不记、文案不说代建', async () => {
    const { audits, store } = audited()
    const { surface, writes } = board({
      exists: [],
      writable: true,
      race: true,
      writeCode: 'EEXIST',
      store
    })
    const out = await surface.run(FLEET_COMMANDS.openBoard, { workspaceId: 'w-main' })
    expect(out.ok).toBe(true)
    expect(out).not.toHaveProperty('unverified')
    expect(out.message).not.toContain('代建')
    expect(audits).toEqual([])
    expect(writes).toHaveLength(1)
  })

  it('写入自己说成功但文件仍不在（网络盘 / 沙箱拦截）→ 复验说了算：仍 board_missing，且不记代建审计', async () => {
    const { audits, store } = audited()
    const { surface, writes, methods } = board({
      exists: [],
      writable: true,
      writeNoop: true,
      store
    })
    const error = await surface
      .run(FLEET_COMMANDS.openBoard, { workspaceId: 'w-main' })
      .then(() => null)
      .catch((cause) => cause)
    expect(error.code).toBe('board_missing')
    expect(writes).toHaveLength(1)
    expect(error.message).toContain('新建之后立刻再探测仍判为 missing')
    expect(audits).toEqual([])
    expect(methods()).not.toContain('editor.open')
  })

  it('远端宿主：本机 fs 恰好能写也不建存根（跨机 fs 不可达 → 按 D76 走未核验成功）', async () => {
    const remote = { ...MAIN, id: 'w-ssh', hostId: 'ssh:box', path: '/home/u/proj' }
    const { audits, store } = audited()
    const { surface, writes, methods } = board({
      catalog: { workspaces: [remote] },
      exists: [],
      writable: true,
      store
    })
    const out = await surface.run(FLEET_COMMANDS.openBoard, {
      workspaceId: 'w-ssh',
      path: 'board.fleet'
    })
    expect(out).toMatchObject({ ok: true, unverified: true })
    expect(writes).toEqual([])
    expect(audits).toEqual([])
    expect(methods()).toContain('editor.open')
  })

  it('越界 path 不代建（探针出的是 unknown，写文件这一步根本到不了）', async () => {
    const { surface, writes, methods } = board({ exists: [], writable: true })
    const out = await surface.run(FLEET_COMMANDS.openBoard, {
      workspaceId: 'w-main',
      path: '../escape.fleet'
    })
    expect(writes).toEqual([])
    expect(out).toMatchObject({ ok: true, unverified: true })
    expect(methods()).toContain('editor.open')
  })
})

// T-157 真机缺陷：`fleet.openBoard` 回 ok:true 用户却什么都看不到——`editor.open` 打在了**不是当前
// 焦点**的工作区（焦点在任务工作树 agent-T-*，板子开在项目主工作区），而 editor.open 不抛错 ≠ 窗口
// 切过去了。口径：确定 editor.open 的目标之后、发打开请求之前，目标不是焦点就先 workspace.open 切
// 过去；焦点与目标相同不切；切失败不中断但文案点名「窗口没切」；焦点无从得知照切（幂等）但不许冒
// 「已切到前台」。workspace.open 只挂在这条显式命令里，绝不挂到轮询 / 事件 / 钩子上。
describe('fleet.openBoard 的切前台（T-157：开在用户没在看的窗口里等于没打开）', () => {
  /** workspace.open 的那几次调用（带参数），用来钉「切了哪个工作区、切了几次」。 */
  const opened = (calls) =>
    calls.filter(([method]) => method === 'workspace.open').map(([, params]) => params)
  /** 切前台必须排在打开请求**之前**，否则 editor.open 仍旧打在没切过来的窗口上。 */
  const frontBeforeOpen = (calls) =>
    calls.findIndex(([method]) => method === 'workspace.open') <
    calls.findIndex(([method]) => method === 'editor.open')

  it('1 隐式锚点是任务工作树、改锚到主工作区 → 打开前把主工作区切到前台并点名', async () => {
    const { surface, calls } = board({ focus: 'w-task', exists: [MAIN_FLEET] })
    const out = await surface.run(FLEET_COMMANDS.openBoard)
    expect(out.ok).toBe(true)
    expect(opened(calls)).toEqual([{ workspaceId: 'w-main' }])
    expect(frontBeforeOpen(calls)).toBe(true)
    expect(out.message).toContain('已把它切到前台')
    expect(out.message).toContain('原先焦点在 agent-T-119')
    expect(out.message).toContain('已按「项目主工作区优先」改锚')
    // 焦点是锚点链读来的，比较时不补第二次 readContext。
    expect(calls.filter(([method]) => method === 'workspace.readContext')).toHaveLength(1)
  })

  it('2 焦点就是打开目标 → 一次 workspace.open 都不发（别白动用户窗口状态）', async () => {
    const implicit = board({ focus: 'w-main', exists: [MAIN_FLEET] })
    const out = await implicit.surface.run(FLEET_COMMANDS.openBoard)
    expect(out.ok).toBe(true)
    expect(out.message).not.toContain('切到前台')
    expect(implicit.methods()).not.toContain('workspace.open')
    expect(implicit.methods()).toContain('editor.open')

    const explicit = board({
      focus: 'w-task',
      exists: ['D:/project/orca-fleet-console/agent-T-119/fleet.fleet']
    })
    const explicitOut = await explicit.surface.run(FLEET_COMMANDS.openBoard, {
      workspaceId: 'w-task'
    })
    expect(explicitOut.ok).toBe(true)
    expect(explicit.methods()).not.toContain('workspace.open')
    // 显式 args 档本来不发 readContext：为了比焦点补一次，且只补一次。
    expect(explicit.calls.filter(([method]) => method === 'workspace.readContext')).toHaveLength(1)
  })

  it('3 workspace.open 抛错 → 不中断，editor.open 照发、ok:true，文案点名「窗口没切」+ 原因', async () => {
    const { surface, calls } = board({
      focus: 'w-task',
      exists: [MAIN_FLEET],
      fails: { 'workspace.open': 'This window cannot show w-main.' }
    })
    const out = await surface.run(FLEET_COMMANDS.openBoard)
    expect(out.ok).toBe(true)
    expect(out).not.toHaveProperty('unverified')
    expect(calls.filter(([method]) => method === 'editor.open')).toEqual([
      ['editor.open', { workspaceId: 'w-main', path: DEFAULT_BOARD_PATH }]
    ])
    expect(out.message).toContain('窗口没切')
    expect(out.message).toContain('切前台没成（This window cannot show w-main.）')
    expect(out.message).not.toContain('已把它切到前台')
  })

  it('4 D76 未核验分支同样切前台，unverified/note 都保留', async () => {
    const { surface, calls } = board({ focus: 'w-task', probeBroken: true })
    const out = await surface.run(FLEET_COMMANDS.openBoard, {
      workspaceId: 'w-main',
      path: 'board.fleet'
    })
    expect(out).toMatchObject({ ok: true, unverified: true, command: 'fleet.openBoard' })
    expect(out.note).toContain('宿主已接手打开，插件无法核验文件是否存在')
    expect(out.note).toContain('已把它切到前台')
    expect(out.message).toContain('已把它切到前台')
    expect(opened(calls)).toEqual([{ workspaceId: 'w-main' }])
    expect(frontBeforeOpen(calls)).toBe(true)

    // 兜底档：锚点链自己已经切过一次，这里不重复切，但那句账仍要落进 note。
    const fallback = board({
      focus: null,
      probeBroken: true,
      projects: { projects: [{ id: 'p-1', name: 'orca-fleet-console' }] },
      catalog: { workspaces: [MAIN] }
    })
    const fallbackOut = await fallback.surface.run(FLEET_COMMANDS.openBoard)
    expect(fallbackOut.unverified).toBe(true)
    expect(fallbackOut.note).toContain('已把它切到前台')
    expect(opened(fallback.calls)).toEqual([{ workspaceId: 'w-main' }])
  })

  it('5 读不到焦点（readContext 抛错）→ 仍切（幂等），但文案不许谎称已切到前台', async () => {
    const { surface, calls } = board({
      exists: [MAIN_FLEET],
      fails: { 'workspace.readContext': 'workspace:read not granted' }
    })
    const out = await surface.run(FLEET_COMMANDS.openBoard, { workspaceId: 'w-main' })
    expect(out.ok).toBe(true)
    expect(opened(calls)).toEqual([{ workspaceId: 'w-main' }])
    expect(frontBeforeOpen(calls)).toBe(true)
    expect(out.message).not.toContain('已把它切到前台')
    expect(out.message).not.toContain('已切到前台')
    expect(out.message).toContain('焦点无从得知')
  })

  it('5b 焦点在别的项目、调用方显式指名 → 不抢窗口，但文案点名「没有动你的窗口」', async () => {
    const OTHER = {
      id: 'w-other',
      kind: 'worktree',
      name: 'other-repo',
      project: 'other-repo',
      projectId: 'p-2',
      path: 'D:/project/other-repo',
      branch: 'main',
      hostId: 'local'
    }
    const { surface, calls } = board({
      catalog: { workspaces: [MAIN, TASK, OTHER] },
      exists: ['D:/project/other-repo/fleet.fleet']
    })
    const out = await surface.run(FLEET_COMMANDS.openBoard, {
      workspaceId: 'w-other',
      path: 'fleet.fleet'
    })
    expect(out.ok).toBe(true)
    expect(calls.filter(([method]) => method === 'workspace.open')).toEqual([])
    expect(out.message).toContain('没有动你的窗口')
    expect(out.message).toContain('焦点在 agent-T-119')
  })
})

describe('fleet.newTask → fleet.createTask 同一实现', () => {
  it('带 {title,prompt} 直接建任务并回报 id；不带返回指引', async () => {
    const { surface, created } = deps({ call: null })
    const out = await surface.run(FLEET_COMMANDS.newTask, {
      title: '波次 4',
      prompt: '写自动化设计注记'
    })
    expect(created).toEqual([{ title: '波次 4', prompt: '写自动化设计注记' }])
    expect(out).toMatchObject({
      ok: true,
      taskId: 'T-9',
      message: '已创建任务 T-9（pending_approval，批准后由调度器派发）。'
    })

    const guide = await surface.run(FLEET_COMMANDS.newTask)
    expect(guide.message).toContain('新建任务')
    expect(created).toHaveLength(1)
  })
})

describe('fleet.cleanup（F-405 数据源）', () => {
  it('单任务：message=回收提示、path 随行；无提示任务给明确空态', async () => {
    const rows = new Map([
      ['T-7', { id: 'T-7', hint: 'T-7 已结束（done）：工作区 /w/T-7 可回收。', path: '/w/T-7' }]
    ])
    const { surface } = deps({ call: null, rows })
    expect(await surface.run(FLEET_COMMANDS.cleanup, { taskId: 'T-7' })).toEqual({
      ok: true,
      command: 'fleet.cleanup',
      message: 'T-7 已结束（done）：工作区 /w/T-7 可回收。',
      path: '/w/T-7'
    })
    expect(await surface.run(FLEET_COMMANDS.cleanup, { taskId: 'T-8' })).toMatchObject({
      message: '任务 T-8 暂无回收提示（未结束或没有 worktree 线索）。',
      path: null
    })
  })

  it('汇总：count + 前若干条；空态一句话', async () => {
    const rows = new Map([
      ['T-1', { id: 'T-1', hint: 'T-1 回收提示', path: '/w/T-1' }],
      ['T-2', { id: 'T-2', hint: 'T-2 回收提示', path: '/w/T-2' }]
    ])
    const { surface } = deps({ call: null, rows })
    const out = await surface.run(FLEET_COMMANDS.cleanup)
    expect(out.message).toBe('待回收 2 个：T-1 回收提示；T-2 回收提示')

    const empty = deps({ call: null, rows: new Map() })
    expect((await empty.surface.run(FLEET_COMMANDS.cleanup)).message).toBe(
      '没有待回收的 worktree。'
    )
  })

  // F-758：worker 的 list() 从此带 gone/unknown 分账，消息必须交代——185 掉到 19 不是丢了记录。
  it('汇总：分账拼进消息；全 gone 时空态改口，不许说「没有待回收的 worktree」', async () => {
    const one = new Map([['T-1', { id: 'T-1', hint: 'T-1 回收提示', path: '/w/T-1' }]])
    const some = deps({ call: null, rows: one, tally: { gone: 166, unknown: 3 } })
    expect((await some.surface.run(FLEET_COMMANDS.cleanup)).message).toBe(
      '待回收 1 个；另有 166 条记录的工作区已不在盘上、3 条无法核实：T-1 回收提示'
    )
    const allGone = deps({ call: null, rows: new Map(), tally: { gone: 166, unknown: 0 } })
    expect((await allGone.surface.run(FLEET_COMMANDS.cleanup)).message).toBe(
      '166 条记录的工作区已不在盘上——盘上没有待回收的目录。'
    )
  })
})

// D70：真机形态是「96 行待回收 / 预算只够 30 棵」，而 previewTasks 只渲染前 5 行——list() 行序 =
// probeMany 发车序，所以被展示的前 5 行永远有真读数，逐行「未逐一核查」出现 0 次（真机 message
// 长度 1233，0 次）。降级结论必须由**消息头部**承担；反过来全核查时必须一字不提，静默即准确。
describe('fleet.cleanup 汇总的降级信息（D70）', () => {
  function summary({ count, probed, budgetMs, unchecked }) {
    const items = Array.from({ length: count }, (_, i) => ({
      id: `T-${i}`,
      hint:
        `T-${i} 已结束（done）：工作区 D:/wt/T-${i} 可回收` +
        (unchecked && i >= probed ? '⚠ 该工作树的未提交改动未逐一核查' : ''),
      path: `D:/wt/T-${i}`
    }))
    return createSurfaceCommands({
      orca: {},
      call: null,
      store: {},
      observer: {
        async snapshot() {
          return { revision: 0, tasks: [] }
        }
      },
      taskActions: {
        async createTask() {
          return { taskId: 'T-9' }
        }
      },
      cleanup: {
        async hintFor() {
          return null
        },
        async list() {
          return { count, items, scanned: { probed, total: count, budgetMs, unchecked } }
        }
      }
    })
  }

  it('(i) count > 预览条数且 unchecked：降级出现在消息头部，而不是第 6 行以后', async () => {
    const out = await summary({ count: 96, probed: 30, budgetMs: 800, unchecked: true }).run(
      FLEET_COMMANDS.cleanup
    )
    const head = out.message.slice(0, out.message.indexOf('：'))
    expect(head).toBe('待回收 96 个（脏读时间预算 800ms 已用尽，本轮只核查 30/96 棵，其余未核查）')
    expect(out.message.indexOf('未核查')).toBeLessThan(out.message.indexOf('T-0 已结束'))
    expect(out.message).toContain('… 共 96 条')
    expect(out.path).toBe('D:/wt/T-0')
  })

  it('G：前 5 行各自带自己的读数或未核查态（逐行标记不许因为头部结论而退化）', async () => {
    const out = await summary({ count: 8, probed: 2, budgetMs: 100, unchecked: true }).run(
      FLEET_COMMANDS.cleanup
    )
    expect(out.message).toContain('本轮只核查 2/8 棵')
    const body = out.message.slice(out.message.indexOf('：'))
    expect(body).toContain('T-0 已结束（done）：工作区 D:/wt/T-0 可回收；T-1')
    expect(body).toContain(
      'T-2 已结束（done）：工作区 D:/wt/T-2 可回收⚠ 该工作树的未提交改动未逐一核查'
    )
    expect(body).toContain(
      'T-4 已结束（done）：工作区 D:/wt/T-4 可回收⚠ 该工作树的未提交改动未逐一核查'
    )
    expect((body.match(/未逐一核查/g) ?? []).length).toBe(3)
    expect(body).not.toContain('T-5 已结束')
  })

  it('(h) 全核查完成：既不许出现「未核查」，也不许加「已全部核查」这类自证式免责声明', async () => {
    for (const count of [3, 96]) {
      const out = await summary({ count, probed: count, budgetMs: 800, unchecked: false }).run(
        FLEET_COMMANDS.cleanup
      )
      expect(out.message).not.toContain('核查')
      expect(out.message).not.toContain('预算')
      expect(out.message.startsWith(`待回收 ${count} 个：`)).toBe(true)
    }
    const few = await summary({ count: 3, probed: 3, budgetMs: 800, unchecked: false }).run(
      FLEET_COMMANDS.cleanup
    )
    expect(few.message).toBe(
      '待回收 3 个：T-0 已结束（done）：工作区 D:/wt/T-0 可回收；T-1 已结束（done）：工作区 D:/wt/T-1 可回收；T-2 已结束（done）：工作区 D:/wt/T-2 可回收'
    )
  })

  it('cleanup 替身没给 scanned（旧返回体）→ 退回旧文案，不崩也不凭空报降级', async () => {
    const surface = deps({
      call: null,
      rows: new Map([['T-1', { id: 'T-1', hint: 'T-1 回收提示', path: '/w/T-1' }]])
    }).surface
    expect((await surface.run(FLEET_COMMANDS.cleanup)).message).toBe('待回收 1 个：T-1 回收提示')
  })
})

describe('fleet.showRunning / fleet.showAttention', () => {
  const snapshot = {
    revision: 1,
    tasks: [
      { id: 'T-1', title: '跑 diff', status: 'running', lane: 'running' },
      { id: 'T-2', title: '等评审', status: 'wait_review', lane: 'review' },
      { id: 'T-3', title: '等你批', status: 'pending_approval', lane: 'needs_you' },
      { id: 'T-4', title: '排队', status: 'queued', lane: 'queued' }
    ],
    projects: [{ id: 'a', name: 'A', active: 2, limit: 3 }],
    globalCap: 8
  }

  it('showRunning：名额文案 + 仅 running lane', async () => {
    const { surface } = deps({ call: null, snapshot })
    const out = await surface.run(FLEET_COMMANDS.showRunning)
    expect(out.message).toBe('运行中 2 / 名额 3；T-1 跑 diff')
    expect(out).toMatchObject({ used: 2, cap: 3, running: 1 })
  })

  it('showAttention：needs_you + review 分列；全空有全空的话术', async () => {
    const { surface } = deps({ call: null, snapshot })
    const out = await surface.run(FLEET_COMMANDS.showAttention)
    expect(out.message).toBe('需要你 T-3 等你批；待审 T-2 等评审')
    expect(out).toMatchObject({ needs: 1, review: 1 })

    const quiet = deps({ call: null, snapshot: { ...snapshot, tasks: [] } })
    expect((await quiet.surface.run(FLEET_COMMANDS.showAttention)).message).toBe(
      '没有需要处理的任务（待审 0 · 需你 0）。'
    )
  })
})

// D61：fleet.command 的已知键类型不对必须显式失败。真机踩法（审计 §45.5）：调用方把
// tasks.id（INTEGER 主键）当 taskId 传成数字 104，旧分流只看 typeof === 'string'，于是静默
// 掉进无参汇总分支，7742ms 后答的是「全部待回收」而不是它问的那一个任务。
describe('fleet.command 的 args 类型校验（D61）', () => {
  /** 带计数的 cleanup / taskActions 桩：既能断言文案，也能断言「一次都没往下走」。 */
  function instrumented({
    call = null,
    rows = new Map(),
    orca = { commands: { register: vi.fn() } }
  } = {}) {
    const seen = { hintFor: [], list: 0, createTask: [] }
    const surface = createSurfaceCommands({
      orca,
      call,
      store: {},
      observer: {
        async snapshot() {
          return { revision: 0, tasks: [], projects: [] }
        }
      },
      taskActions: {
        async createTask(input) {
          seen.createTask.push(input)
          return { taskId: 'T-9' }
        }
      },
      cleanup: {
        async hintFor(taskId) {
          seen.hintFor.push(taskId)
          return rows.get(taskId) ?? null
        },
        async list() {
          seen.list += 1
          return { count: rows.size, items: [...rows.values()] }
        }
      }
    })
    return { surface, seen }
  }

  it('(e) 数字型 taskId → invalid_params，且汇总扫描一次都没跑', async () => {
    const { surface, seen } = instrumented()
    await expect(surface.run(FLEET_COMMANDS.cleanup, { taskId: 104 })).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('taskId 必须是文本键，如 "T-104"')
    })
    const error = await surface.run(FLEET_COMMANDS.cleanup, { taskId: 104 }).catch((e) => e)
    expect(error.message).toContain('tasks.id 是数字主键')
    expect(error.message).toContain('task_id 文本')
    expect(seen.list).toBe(0)
    expect(seen.hintFor).toEqual([])
  })

  it('文本 taskId 照常走单任务路径（校验不误伤），汇总仍然只在无参时跑', async () => {
    const rows = new Map([['T-7', { id: 'T-7', hint: 'T-7 回收提示', path: '/w/T-7' }]])
    const { surface, seen } = instrumented({ rows })
    expect((await surface.run(FLEET_COMMANDS.cleanup, { taskId: 'T-7' })).message).toBe(
      'T-7 回收提示'
    )
    expect(seen.hintFor).toEqual(['T-7'])
    expect(seen.list).toBe(0)
    expect((await surface.run(FLEET_COMMANDS.cleanup)).message).toBe('待回收 1 个：T-7 回收提示')
    expect(seen.list).toBe(1)
  })

  it('空串 / null / 数组型 taskId 同样拒绝，不回退成汇总', async () => {
    const { surface, seen } = instrumented()
    await expect(surface.run(FLEET_COMMANDS.cleanup, { taskId: '' })).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('args.taskId 是空串')
    })
    await expect(surface.run(FLEET_COMMANDS.cleanup, { taskId: null })).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('类型不对（收到 null，应为文本）')
    })
    await expect(surface.run(FLEET_COMMANDS.cleanup, { taskId: ['T-1'] })).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('类型不对（收到 array，应为文本）')
    })
    expect(seen.list).toBe(0)
  })

  it('args 整个不是对象（字符串/数组）→ invalid_params，不静默按无参跑', async () => {
    const { surface, seen } = instrumented()
    await expect(surface.run(FLEET_COMMANDS.cleanup, 'T-104')).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('args 必须是对象或整个省略（收到 string）')
    })
    await expect(surface.run(FLEET_COMMANDS.cleanup, ['T-104'])).rejects.toMatchObject({
      code: 'invalid_params'
    })
    expect(seen.list).toBe(0)
  })

  it('closed 命令的未知键拒绝（D49 的另一半），拼错的 taskid 不会被静默丢掉后按汇总跑', async () => {
    const { surface, seen } = instrumented()
    await expect(surface.run(FLEET_COMMANDS.cleanup, { taskid: 'T-1' })).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('args 有未知键 "taskid"')
    })
    expect(seen.list).toBe(0)
  })

  it('fleet.openBoard / fleet.newTask 的已知键按同一口径校，且拒绝时一次 host call / createTask 都不发', async () => {
    const call = vi.fn(async () => ({ opened: true }))
    const { surface, seen } = instrumented({ call })
    await expect(surface.run(FLEET_COMMANDS.openBoard, { workspaceId: 12 })).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('args.workspaceId 类型不对（收到 number，应为文本）')
    })
    expect(call).not.toHaveBeenCalled()
    await expect(
      surface.run(FLEET_COMMANDS.newTask, { title: 40, prompt: 'x' })
    ).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('args.title 类型不对（收到 number，应为文本）')
    })
    expect(seen.createTask).toEqual([])
    // 本格只放行 CREATE_TASK_PARAM_KEYS 里的键；未知键在这儿就拒（见下面 F-736），不再等 fleet.createTask 兜。
    await expect(
      surface.run(FLEET_COMMANDS.newTask, { title: 'a', prompt: 'b', projectId: 'p' })
    ).resolves.toMatchObject({ taskId: 'T-9' })
  })

  // F-736：newTask 那格从 closed:false 换成「键表导出自 CREATE_TASK_PARAM_KEYS 的 closed:true」，
  // 于是拼错的键在转交之前就拒，两道闸共用同一份键集、不会各报一遍。
  it('newTask 的未知键在转交之前就拒，文案指回 fleet.createTask 的口径', async () => {
    const { surface, seen } = instrumented()
    const error = await surface
      .run(FLEET_COMMANDS.newTask, { title: 'a', prompt: 'b', maxTurn: 400 })
      .catch((caught) => caught)
    expect(error.code).toBe('invalid_params')
    expect(error.message).toContain('args 有未知键 "maxTurn"')
    expect(error.message).toContain('fleet.createTask')
    expect(error.message).not.toContain('400')
    expect(seen.createTask).toEqual([])
  })

  it('闭集闸在前、类型闸在后：一个错只报一遍，已知键的值仍转交 fleet.createTask 判', async () => {
    const { surface, seen } = instrumented()
    const both = await surface
      .run(FLEET_COMMANDS.newTask, { title: 40, prompt: 'x', zzz: 1 })
      .catch((caught) => caught)
    expect(both.message).toContain('"zzz"')
    expect(both.message).not.toContain('类型不对')
    expect(seen.createTask).toEqual([])
    await expect(
      surface.run(FLEET_COMMANDS.newTask, { title: 40, prompt: 'x' })
    ).rejects.toMatchObject({
      code: 'invalid_params',
      message: expect.stringContaining('args.title 类型不对（收到 number，应为文本）')
    })
    // type:'any' 的语义是「键名已知、值由 fleet.createTask 校」——这里不许重复判据。
    await expect(
      surface.run(FLEET_COMMANDS.newTask, { title: 'a', prompt: 'b', base: 42 })
    ).resolves.toMatchObject({ taskId: 'T-9' })
    expect(seen.createTask.at(-1)).toEqual({ title: 'a', prompt: 'b', base: 42 })
  })

  it('命令面板路径（register 的 handler）同样在入口拒绝', async () => {
    const commands = new Map()
    const orca = { commands: { register: (id, handler) => commands.set(id, handler) } }
    const { surface, seen } = instrumented({ orca })
    expect(surface.register()).toBe(5)
    await expect(
      commands.get(FLEET_COMMANDS.cleanup)(
        { taskId: 104 },
        { signal: new AbortController().signal }
      )
    ).rejects.toMatchObject({ code: 'invalid_params' })
    expect(seen.list).toBe(0)
  })

  it('无命令入参的命令不受校验影响（省略 args 一律放行）', async () => {
    const { surface } = instrumented()
    await expect(surface.run(FLEET_COMMANDS.showRunning, { whatever: 1 })).resolves.toMatchObject({
      ok: true
    })
    await expect(surface.run(FLEET_COMMANDS.showAttention)).resolves.toMatchObject({ ok: true })
  })
})

describe('run / register', () => {
  it('未知命令抛 invalid_params；空命令名也拦', async () => {
    const { surface } = deps({ call: null })
    await expect(surface.run('fleet.nope')).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(surface.run(undefined)).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('register 把五条命令全挂上 orca.commands.register，面板路径 handler 返回 message 字符串；无 API 返回 0', async () => {
    const snapshot = { revision: 0, tasks: [], projects: [{ id: 'a', name: 'A', limit: 3 }] }
    const { surface, commands } = deps({ call: null, snapshot })
    expect(surface.register()).toBe(5)
    expect([...commands.keys()].sort()).toEqual(Object.values(FLEET_COMMANDS).sort())
    const message = await commands.get(FLEET_COMMANDS.showAttention)(
      {},
      { signal: new AbortController().signal }
    )
    expect(typeof message).toBe('string')
    expect(message).toBe('没有需要处理的任务（待审 0 · 需你 0）。')

    const bare = createSurfaceCommands({
      orca: {},
      call: null,
      store: {},
      observer: {
        async snapshot() {
          return snapshot
        }
      },
      taskActions: {
        async createTask() {
          return { taskId: 'T-1' }
        }
      },
      cleanup: {
        async hintFor() {
          return null
        },
        async list() {
          return { count: 0, items: [] }
        }
      }
    })
    expect(bare.register()).toBe(0)
  })

  it('call=null 时 openBoard 报 unavailable，其余命令照常（宿主降级不连坐）', async () => {
    const { surface } = deps({ call: null })
    await expect(surface.run(FLEET_COMMANDS.openBoard)).rejects.toMatchObject({
      code: 'unavailable'
    })
    await expect(surface.run(FLEET_COMMANDS.cleanup)).resolves.toMatchObject({ ok: true })
  })
})
