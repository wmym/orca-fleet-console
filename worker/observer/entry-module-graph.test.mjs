/**
 * D12 回归：worker 入口模块图不得静态依赖 worker/scheduler/fleet-scheduler.mjs。
 *
 * 两条防线：
 * 1. 静态扫描 worker/main.mjs 与 worker/observer 下所有 .mjs 的 import/export-from 说明符，
 *    覆盖目录里未来新增的文件；出现 fleet-scheduler.mjs 即红。
 * 2. 在临时目录里复制 worker/shared、删掉 scheduler/fleet-scheduler.mjs，再用真实 Node 导入
 *    worker/main.mjs 并 activate：必须能启动、写 scheduler.unavailable，快照照常产出。
 *    （只靠可注入 loader 的测试抓不到 D12——真实入口在测试文件 import 时就先把 scheduler 拉崩了。）
 */

import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import { FLEET_WRAP_UP_DIRECTIVE, FLEET_WRAP_UP_MARKER } from '../../shared/fleet-wrap-up.mjs'
import { applyFleetWrapUp } from '../host/orca-runner.mjs'
import {
  FLEET_WRAP_UP_DIRECTIVE as REEXPORTED_DIRECTIVE,
  FLEET_WRAP_UP_MARKER as REEXPORTED_MARKER
} from '../hooks/fleet-hooks.mjs'

const here = import.meta.dirname
const workerDir = resolve(here, '..')
const pluginDir = resolve(here, '../..')

/** 去掉注释但保留字符串，避免注释里出现的 "import" 干扰静态扫描。 */
function stripComments(source) {
  let out = ''
  let i = 0
  let state = 'code'
  while (i < source.length) {
    const c = source[i]
    const n = source[i + 1]
    if (state === 'code') {
      if (c === '/' && n === '/') {
        state = 'line'
        i += 2
        continue
      }
      if (c === '/' && n === '*') {
        state = 'block'
        i += 2
        continue
      }
      if (c === "'" || c === '"' || c === '`') {
        state = c
        out += c
        i += 1
        continue
      }
      out += c
      i += 1
      continue
    }
    if (state === 'line') {
      if (c === '\n') {
        state = 'code'
        out += c
      }
      i += 1
      continue
    }
    if (state === 'block') {
      if (c === '*' && n === '/') {
        state = 'code'
        i += 2
      } else {
        i += 1
      }
      continue
    }
    // 字符串/模板字面量：保留原文，跳过转义。
    out += c
    if (c === '\\') {
      out += source[i + 1] ?? ''
      i += 2
      continue
    }
    if (c === state) {
      state = 'code'
    }
    i += 1
  }
  return out
}

const STATIC_IMPORT = /\bimport\s+(?:[^'"]*?\s+from\s+)?(['"])([^'"]+)\1/g
const STATIC_EXPORT_FROM = /\bexport\s+(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s+from\s+(['"])([^'"]+)\1/g

/** 代码里所有**静态** import / export-from 的模块说明符（动态 import(...) 不算）。 */
function staticSpecifiers(source) {
  const code = stripComments(source)
  const specs = []
  for (const regex of [STATIC_IMPORT, STATIC_EXPORT_FROM]) {
    regex.lastIndex = 0
    let match
    while ((match = regex.exec(code)) !== null) {
      specs.push(match[2])
    }
  }
  return specs
}

function listMjsFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      return listMjsFiles(full)
    }
    return entry.isFile() && entry.name.endsWith('.mjs') ? [full] : []
  })
}

const sharedDir = join(pluginDir, 'shared')
const WRAP_UP_LEAF = 'shared/fleet-wrap-up.mjs'
const FLEET_HOOKS = 'worker/hooks/fleet-hooks.mjs'
const ORCA_RUNNER = 'worker/host/orca-runner.mjs'

/** 绝对路径 → 插件根相对、posix 风格的模块键（红字里能直接抄进命令行）。 */
function moduleKey(absPath) {
  return absPath.slice(pluginDir.length + 1).replaceAll('\\', '/')
}

/**
 * F-742 §3.1 的产品模块图：worker/** + shared/** 下所有**非测试** .mjs，
 * 边 = 静态相对 import / export-from（node: 与裸包名不算，它们不在本插件图上）。
 *
 * `unresolved` 一起返回是有原因的：一条解析不到的相对说明符 = 扫描器看不见的边，
 * 那时「0 环」可能是假的。所以它必须与环数同时被断言。
 * @returns {{ edges: Map<string, string[]>, unresolved: string[] }}
 */
function productModuleGraph() {
  const files = [...listMjsFiles(workerDir), ...listMjsFiles(sharedDir)]
    .filter((file) => !file.endsWith('.test.mjs'))
    .map(moduleKey)
    .sort()
  const known = new Set(files)
  const edges = new Map()
  const unresolved = []
  for (const mod of files) {
    const abs = resolve(pluginDir, mod)
    const targets = []
    for (const spec of staticSpecifiers(readFileSync(abs, 'utf8'))) {
      if (!spec.startsWith('.')) continue
      const target = moduleKey(resolve(dirname(abs), spec))
      if (!known.has(target)) {
        unresolved.push(`${mod} -> ${spec}`)
        continue
      }
      targets.push(target)
    }
    edges.set(mod, targets)
  }
  return { edges, unresolved }
}

/**
 * 图里所有环，每项是首尾同节点的路径。真闸判定与下面的变异自证**共用这同一个函数**——
 * 自证另写一份检环逻辑，就等于绿的是影子、真闸没人验过（形状照 editor/size-budget.test.ts:129
 * 的 violationOf()：判定与文案同一个入口）。
 * @param {Map<string, string[]>} edges
 * @returns {string[][]}
 */
function findCycles(edges) {
  const cycles = []
  const state = new Map()
  const stack = []
  const visit = (mod) => {
    state.set(mod, 'stack')
    stack.push(mod)
    for (const next of edges.get(mod) ?? []) {
      if (state.get(next) === 'stack') {
        cycles.push([...stack.slice(stack.indexOf(next)), next])
      } else if (!state.has(next)) {
        visit(next)
      }
    }
    stack.pop()
    state.set(mod, 'done')
  }
  for (const mod of edges.keys()) {
    if (!state.has(mod)) visit(mod)
  }
  return cycles
}

/** 图副本（数组也拷，免得变异污染真图那份断言）。 */
function cloneGraph(edges) {
  return new Map([...edges].map(([mod, targets]) => [mod, [...targets]]))
}

const pathsOf = (cycles) => cycles.map((cycle) => cycle.join(' -> '))

describe('D12：入口模块图不静态依赖 fleet-scheduler.mjs', () => {
  it('worker/main.mjs 的静态导入不含 fleet-scheduler.mjs', () => {
    const specs = staticSpecifiers(readFileSync(join(workerDir, 'main.mjs'), 'utf8'))
    expect(specs.length).toBeGreaterThan(0)
    expect(specs.filter((spec) => spec.endsWith('fleet-scheduler.mjs'))).toEqual([])
  })

  it('worker/observer 下所有 .mjs 的静态导入不含 fleet-scheduler.mjs（含未来新增文件）', () => {
    const files = listMjsFiles(join(workerDir, 'observer'))
    expect(files.length).toBeGreaterThan(0)
    const offenders = files.flatMap((file) =>
      staticSpecifiers(readFileSync(file, 'utf8'))
        .filter((spec) => spec.endsWith('fleet-scheduler.mjs'))
        .map((spec) => `${file} -> ${spec}`)
    )
    expect(offenders).toEqual([])
  })
})

describe('D12：scheduler 文件缺失时 worker 仍能启动并自愈（真实入口）', () => {
  it('删掉 fleet-scheduler.mjs 后，import main 与 activate 都成功，记 scheduler.unavailable 且快照可用', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-d12-'))
    try {
      cpSync(join(pluginDir, 'worker'), join(dir, 'worker'), { recursive: true })
      cpSync(join(pluginDir, 'shared'), join(dir, 'shared'), { recursive: true })
      rmSync(join(dir, 'worker', 'scheduler', 'fleet-scheduler.mjs'))

      writeFileSync(
        join(dir, 'run.mjs'),
        `import activate, { createInMemoryFleetStore } from './worker/main.mjs'
const store = createInMemoryFleetStore()
const noop = () => {}
const orca = {
  host: {
    call: async (method) => {
      if (method === 'workspace.list') return { workspaces: [] }
      if (method === 'agents.list') return { agents: [] }
      return {}
    },
    has: () => true
  },
  panels: { handle: noop, post: noop },
  events: { on: noop },
  storage: { get: async () => undefined, set: noop, delete: noop, keys: async () => [], onDidChange: noop },
  secrets: { get: async () => null, set: noop, delete: noop }
}
const ctx = await activate(orca, {
  store,
  pollIntervalMs: 3_600_000,
  schedulerRetryDelay: async () => {}
})
const audits = store.__audits()
const unavailable = audits.find((entry) => entry.kind === 'scheduler.unavailable')
const snapshot = await ctx.observer.snapshot()
console.log(JSON.stringify({
  schedulerNull: ctx.scheduler === null,
  audits: audits.map((entry) => entry.kind),
  unavailable: unavailable?.detail ?? null,
  tasks: snapshot.tasks
}))
ctx.observer.stop()
`
      )

      const result = spawnSync(process.execPath, [join(dir, 'run.mjs')], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 30_000
      })
      expect(result.status, result.stderr).toBe(0)
      const output = JSON.parse(result.stdout.trim().split('\n').pop())
      expect(output.schedulerNull).toBe(true)
      expect(output.audits).toContain('scheduler.unavailable')
      expect(output.unavailable).toMatchObject({ transient: true, attempts: 3 })
      expect(output.tasks).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})

/**
 * F-742 §3：产品模块图从此只有「0 环」这一种状态。断掉的那条边是
 * `orca-runner → fleet-hooks`（收尾两常量原先住在 hooks，runner 反向取用）。
 */
describe('F-742：产品模块图无环', () => {
  const { edges, unresolved } = productModuleGraph()
  const modules = [...edges.keys()]
  const edgeCount = modules.reduce((total, mod) => total + edges.get(mod).length, 0)

  it('全图 0 环；扫描本身也被锚住，写错 glob 不会伪装成「图是干净的」', () => {
    const scan = `模块 ${modules.length} 个 / 边 ${edgeCount} 条 / 解析不到的相对说明符 ${unresolved.length} 条`
    expect(
      modules.length,
      `一个模块都没扫到（${scan}）——glob 写错了，下面的无环断言没有意义`
    ).toBeGreaterThan(0)
    expect(
      edgeCount,
      `一条 import 边都没扫到（${scan}）——图是空的，无环断言没有意义`
    ).toBeGreaterThan(0)
    expect(
      unresolved,
      `有相对 import 解析不到（${scan}）——「0 环」就成了扫描器瞎了的假绿：\n${unresolved.join('\n')}`
    ).toEqual([])
    const cycles = findCycles(edges)
    expect(cycles, `产品模块图存在环（${scan}）：\n${pathsOf(cycles).join('\n')}`).toEqual([])
  })

  it('变异自证：同一套 findCycles 喂一条人造反向边，确实报出那条环', () => {
    const control = findCycles(cloneGraph(edges))
    expect(control, `真图本应 0 环，实测 ${pathsOf(control).join(' / ')}`).toEqual([])

    const mutated = cloneGraph(edges)
    mutated.get(ORCA_RUNNER).push(FLEET_HOOKS)
    const cycles = findCycles(mutated)
    expect(
      cycles,
      '加一条 orca-runner → fleet-hooks 的反向边却没报出环：检环逻辑是影子实现，第 1 条的绿不可信'
    ).toHaveLength(1)
    expect(cycles[0][0], `环路径要首尾同节点，实测 ${pathsOf(cycles)[0]}`).toBe(cycles[0].at(-1))
    expect(new Set(cycles[0])).toEqual(new Set([ORCA_RUNNER, FLEET_HOOKS]))
  })

  it('变异自证不绑死某一对模块：叶子被污染成有出边时同样报环', () => {
    const mutated = cloneGraph(edges)
    mutated.get(WRAP_UP_LEAF).push(ORCA_RUNNER)
    const cycles = findCycles(mutated)
    expect(cycles, '零出度叶子加了出边却没报环，检环逻辑对「叶子被污染」是瞎的').toHaveLength(1)
    expect(pathsOf(cycles)[0]).toBe(`${WRAP_UP_LEAF} -> ${ORCA_RUNNER} -> ${WRAP_UP_LEAF}`)
  })

  it('叶子是真的叶子：shared/fleet-wrap-up.mjs 的静态说明符为空数组', () => {
    const specs = staticSpecifiers(readFileSync(resolve(pluginDir, WRAP_UP_LEAF), 'utf8'))
    expect(specs, `叶子不得 import 任何东西，实测：${specs.join(', ')}`).toEqual([])
    expect(edges.get(WRAP_UP_LEAF)).toEqual([])
  })

  it('收尾常量只有一个定义点，且 orca-runner 的取用方向只能指向叶子', () => {
    // 两个常量都要钉唯一：只钉 MARKER 时，别处再抄一份 DIRECTIVE（真正被拼进提示词的那半）无人守。
    for (const name of ['FLEET_WRAP_UP_MARKER', 'FLEET_WRAP_UP_DIRECTIVE']) {
      const declarations = modules.filter((mod) =>
        stripComments(readFileSync(resolve(pluginDir, mod), 'utf8')).includes(`const ${name} =`)
      )
      expect(
        declarations,
        `${name} 的定义点必须恰好一份且在叶子，实测：${declarations.join(', ') || '（一份都没有）'}`
      ).toEqual([WRAP_UP_LEAF])
    }
    // 只钉这一条边。task-actions.mjs / main.mjs 今天正当引用 hooks，所以「host 一律不许 import
    // hooks」那种写法立项当天就是红的（F-742 §1.3）。
    expect(
      edges.get(ORCA_RUNNER),
      'orca-runner 又回头 import fleet-hooks——F-742 断掉的那条环复发'
    ).not.toContain(FLEET_HOOKS)
    expect(edges.get(ORCA_RUNNER)).toContain(WRAP_UP_LEAF)
    expect(edges.get(FLEET_HOOKS)).toContain(WRAP_UP_LEAF)
  })
})

describe('F-742：收尾指令搬进叶子后逐字节没变', () => {
  it('marker 与整段 directive 全等于搬前字面量，长度 161 且以 \\n\\n + marker 开头', () => {
    expect(FLEET_WRAP_UP_MARKER).toBe('【fleet 收尾】')
    expect(FLEET_WRAP_UP_DIRECTIVE).toBe(
      '\n\n【fleet 收尾】收尾要求：① 把已完成的部分提交到当前分支（conventional commit 风格，可多次提交）；② 不要 push、不要开 PR、不要 force push 或 git reset --hard，放行由人工在看板点；③ 最后一句话说明改了什么、还差什么。没有全部做完也要先提交已完成的部分。'
    )
    expect(FLEET_WRAP_UP_DIRECTIVE.length).toBe(161)
    expect(FLEET_WRAP_UP_DIRECTIVE.startsWith('\n\n' + FLEET_WRAP_UP_MARKER)).toBe(true)
  })

  it('hooks 侧再导出的是同一对绑定（三个既有引用方才敢一行不改）', () => {
    expect(REEXPORTED_MARKER).toBe(FLEET_WRAP_UP_MARKER)
    expect(REEXPORTED_DIRECTIVE).toBe(FLEET_WRAP_UP_DIRECTIVE)
  })

  it('幂等：applyFleetWrapUp 套两遍，收尾标记在结果里只出现一次', () => {
    const once = applyFleetWrapUp('把登录页重构掉')
    const twice = applyFleetWrapUp(once.text)
    const occurrences = twice.text.split(FLEET_WRAP_UP_MARKER).length - 1
    expect(
      occurrences,
      `收尾指令被拼了两遍（marker 出现 ${occurrences} 次）——两层拼的已经不是同一份文本：\n${twice.text}`
    ).toBe(1)
    expect(twice.text).toBe(once.text)
  })
})
