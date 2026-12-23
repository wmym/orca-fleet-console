/**
 * F-726 §2.1 体积闸 —— 面板与 worker 的源码体积从此有了执法。
 *
 * 口径是「守卫用例 + 明文预算表」而不是 oxlint `max-lines`（PRD §2.1 写死了理由：闸要能表达
 * 「存量给定额、新文件默认档、只准变严」，把超标存量写进 lint overrides 等于把豁免表藏起来）。
 *
 * 四条硬要求，逐条有对应用例：
 * 1. 额度只在**跑测试时读文件**核对，断言里不写死任何行数（否则就成了「改文件顺手改断言」）；
 * 2. 预算表不许有幽灵条目——键在磁盘上找不到文件就红，堵住「改个名绕过闸」；
 * 3. 没进表的文件走默认档（源 400 / 测试 600），默认档超标必须显式进表，不许把默认档调大；
 * 4. 本守卫文件自己也在扫描范围内（PRD §5：别给它开后门），所以它自己就得留在默认档以内。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const pluginDir = resolve(import.meta.dirname, '..')
const SCAN_DIRS = ['editor', 'worker', 'shared']
const SOURCE_RE = /\.(ts|tsx|mjs)$/
const TEST_RE = /\.test\.(ts|tsx|mjs)$/

/** 不在预算表里的新文件额度。调大它=给所有未进表的文件松绑，只能在评审侧点名后发生。 */
const DEFAULT_BUDGET = 400
const DEFAULT_TEST_BUDGET = 600

/**
 * 存量超标文件的定额（实测值向上取整到 50）。**只准变严**：搬箱子降下来的那一笔必须同笔下调，
 * 不许留着旧额度当纪念碑（PRD §5）。
 */
const LINE_BUDGETS: Record<string, number> = {
  'editor/board-insight.test.tsx': 900,
  'editor/board-projection.mjs': 1100,
  'editor/board-projection.test.ts': 1450,
  // F-743 格式规范化把它从 554 顶到 628（对象字面量按 printWidth 100 展开成多行），越过测试默认档 600。
  // 评审侧点名登记：628 向上取整到 50 = 650，仍严于默认档；不是抬默认档，也不是给存量开后门。
  'editor/board-task-modals.test.ts': 650,
  'editor/board.test.tsx': 4350,
  'editor/board.tsx': 2650, // F-755 §1.4 抽段腾行：洞察聚合族 + applyTypography/projectChipText 搬进 board-rerender-guard.ts 后由 2850 下调（实测 2649，向上取整到 50）
  'shared/fleet-protocol.mjs': 450,
  // F-742 §2.1 新建叶子：收尾指令两常量的唯一定义点（断掉 orca-runner → fleet-hooks 那条模块环）。
  // 按落库实测向上取整到 50（实测 24 行），远严于源文件默认档 400——取整依据同 pr-map-keys.mjs 那格。
  'shared/fleet-wrap-up.mjs': 50,
  // PRD v0.1.1 §4.1–4.3：绝对 deadline + 取消信号、唯一提示词文件名、本机 workspace 过滤。
  // 评审侧点名登记：实测 721 向上取整到 50 = 750；测试实测 827 向上取整到 50 = 850。
  'worker/handlers/draft-task.mjs': 750,
  'worker/handlers/draft-task.test.mjs': 850,
  'worker/hooks/fleet-hooks.mjs': 900, // G7（PRD §7）护栏修复后实测 867，评审侧点名向上取整到 50 = 900
  'worker/hooks/fleet-hooks.test.mjs': 1550, // G7 回归用例后实测 1501，评审侧点名向上取整到 50 = 1550
  // G6.6 的跨轮闸门回归测试（六条）加在这里；G6 复核后实测 903，评审侧点名上调 900→950。
  'worker/host/change-summary.test.mjs': 950,
  // F-739 第 1 轮：deps-shell 这对格子是新建的（recycle.mjs 只剩 15 行余量，link-safe 收尾器全搬进来）。
  // 按落库态实测向上取整到 50，仍严于默认档。
  'worker/host/deps-shell.mjs': 300, // 实测 261（oxfmt 落库态）；F-741 §2.1 开缝后 277，评审侧补那一笔 oxfmt 后实测 276，额度未动
  'worker/host/deps-shell.test.mjs': 360, // F-739 §3 矩阵 1–5 实测 344；G3 §3.3 给回收侧桩补一条 HEAD 应答，实测 352
  // F-741 新建格：三道「删掉实现照样全绿」的执法点（否决 / 闭集字面成员 / 永不外抛的形状）
  // + residual 产出 + junction 平台前提。落库实测 324 行，向上取整到 50 = 350，严于默认档 600；
  // 取整依据同 deps-shell.test.mjs 那一格（按落库态实测取整，不留旧额度当纪念碑，也不按额度倒推内容）。
  // F-750 §2.4：三条 RECYCLE_* 成员用例（原 :104-130）搬进 worker/surface/recycle-contract.test.mjs，
  // 同笔下调 350→320（实测 318，向上取整到十位）。DEPS_SHELL_REASONS 那条留在这里。
  'worker/host/deps-shell-contract.test.mjs': 320,
  // F-730 第 1 轮：两格都是新建的（此前没有 orca-host 条目，靠默认档 400/600 兜着）。
  // 源文件加了撞门轮询预算、测试文件加了 6 条轮询用例；按落库态实测取向上取整到 50，
  // 都比默认档严，留着当闸而不是当纪念碑。
  'worker/host/orca-host.mjs': 350, // 实测 350
  'worker/host/orca-host.test.mjs': 450, // 实测 450
  'worker/host/orca-runner.mjs': 3000, // G5（PRD §5）修复后实测 3000，评审侧点名上调 2850→3000
  'worker/host/orca-runner.test.mjs': 4750, // G5 回归用例后实测 4715，评审侧点名上调 4180→4750
  // F-738 新建格：拒绝面（文案表 + 错误类）搬出后的落点，按落库实测向上取整到 50（实测 80）。
  'worker/host/pr-map-errors.mjs': 100,
  // F-740 §3 新建格：构造闸 + 九站点 face + 断环结构断言 + 再导出同一性（8 条）。按落库实测向上取整到
  // 50（实测 181），仍严于测试默认档 600——取整依据是同表 deps-shell.test.mjs 那两格的写法。
  'worker/host/pr-map-errors.test.mjs': 200,
  // F-740 §2.1 新建叶子：两份入参键清单 + 两个请求面名的唯一定义点（断掉 pr-map ↔ pr-map-errors 那条
  // 模块环）。按落库实测向上取整到 50（实测 27），远严于源文件默认档 400。
  'worker/host/pr-map-keys.mjs': 50,
  // PRD v0.1.1 §4.4–4.5：原型键修复 + 原子 RMW 接线；拆出的 KV 变更助手与两份新测试按落库实测
  // 向上取整到 50（78→100、108→150、262→300），仍严于默认档。
  // 评审侧点名登记：pr-map.mjs 实测 562 向上取整到 50 = 600。
  'worker/host/pr-map-kv.mjs': 100,
  'worker/host/pr-map-proto.test.mjs': 150,
  'worker/host/pr-map-rmw.test.mjs': 300,
  'worker/host/pr-map.mjs': 600,
  'worker/host/pr-map.test.mjs': 650, // F-737 §3 矩阵（6 行压成 4 条用例）实测 650，额度未动
  // F-731 轮次判据 + F-733 改 run_id 列归属 + F-736 createTask 未知入参闸（评审侧预授权 2200→2260，
  // 按实测向上取整到 50，不拿上限当指标）；实测 2220 / 3754
  'worker/host/task-actions.mjs': 2250,
  // F-736 §3 闸用例（评审侧预授权 3650→3760）；G6.1 timeoutSec 矩阵 + G6.2 paused 答复不回退那组
  // 加在这里，评审侧点名登记：实测 3845 向上取整到 50 = 3850。
  'worker/host/task-actions.test.mjs': 3850,
  // F-732 第 1 轮：逐包普查（只出数不翻闸）落在这对文件里，两格按 brief §6 的预授值 700 / 1150 收，
  // 实测数字是落库态；下一轮若把箱子搬薄了必须同笔下调，别留着旧额度当纪念碑。
  // G3 §3.1/§3.2：入口探针提到源校验之前 + 扫描器的 incomplete 证词（`errors` 一列）加在这对文件里。
  // 两格都是**加法**（没有搬薄的可能：判据与它的证词隔开就没人能保证闸门读的是同一份），
  // 评审侧在这里点名调额，按落库实测向上取整。
  'worker/host/worktree-deps.mjs': 720, // G3 后实测 720（原 700）
  'worker/host/worktree-deps.test.mjs': 1260, // G3 §3.1 两形 + §3.2 四形（实测 1251，原 1150）
  // G6（PRD §6.1–§6.6）在 main.mjs 落了三项入口修复（配置通道读取、事件归属闸、内存 store 时间戳），
  // 评审侧点名登记：实测 2999 向上取整到 50 = 3000。不是抬默认档、也不动别的格子。
  'worker/main.mjs': 3000,
  // F-742 §3 落点：产品模块图无环 + 变异自证那组断言加在这里（此前没进表，吃测试默认档 600）。
  // 按落库实测向上取整到 50（实测 381 行）= 400，登记即变严：600 → 400。
  'worker/observer/entry-module-graph.test.mjs': 400,
  // G6.3 配置通道 / G6.4 事件归属 / G6.5 内存 store 时间戳三组回归加在这里。
  // 评审侧点名登记：实测 3388 向上取整到 50 = 3400。
  'worker/observer/main-wiring.test.mjs': 3400,
  'worker/observer/observer.mjs': 1700, // G7 修复后实测 1665，评审侧点名上调 1650→1700
  'worker/observer/observer.test.mjs': 3300, // G7 回归用例后实测 3292，评审侧点名上调 3100→3300
  'worker/scheduler/fleet-scheduler.mjs': 2300, // G8（PRD §8）修复后实测 2295，评审侧点名上调 2100→2300
  'worker/scheduler/fleet-scheduler.test.mjs': 4900, // G8 回归用例后实测 4875，评审侧点名上调 4350→4900
  'worker/store/fleet-store.mjs': 1650, // G8 修复 + §4.5 mutateKv 后实测 1650，评审侧点名上调 1600→1650
  'worker/store/fleet-store.test.mjs': 2250, // G8 与 §4.5 并发读改写回归用例后实测 2204，评审侧点名上调 2050→2250
  'worker/surface/commands.mjs': 1100, // F-736 newTask 键表导出自 CREATE_TASK_PARAM_KEYS（实测 1091，额度未动）
  'worker/surface/commands.test.mjs': 1450, // F-736 §3.5/3.6 用例（评审侧预授权 1400→1500，按实测取整到 50）；实测 1435
  'worker/surface/notifications.mjs': 450,
  'worker/surface/notifications.test.mjs': 750,
  // F-728 第 1 轮（评审侧点名调额）：回收执行档加依赖图闸门 +67 行、闸门用例 +218 行。
  // 立项 brief 只数了既有 812/1160 行，没核这两格额度，超限是 brief 的账，不是实现的账。
  // 仍不给拆模块放行：recycle.mjs 854 行的闸门是「一条写命令都不发」的安全闸，拆薄会把判据与
  // 处置拉开，反而看不清谁拦住了删除；真正的拆分留给 F-726 那条主线去做。
  // F-750 那一刀不被这条拒绝推翻、是被绕开的：搬走的只有「枚举有哪几个值」「文本怎么解析」这类无副作用
  // 的形状件，判据、处置、审计、闸门（含 assertRecycleParamKeys 与 F-748 通道——其 PENDING_SHELL_REASONS 于 F-753 §2.2 挪进 contract 与预报共用）
  // 一行都没动，拦住删除的那几行仍全部留在 recycle.mjs。
  // F-750 §2.1 新建格：上面那 10 段形状件的唯一定义点（实测 159），额度取 brief §2.5 预授的 ≤190，
  // 仍严于源文件默认档 400。
  'worker/surface/recycle-contract.mjs': 210, // G3 §3.2/§3.3 的新枚举成员与 totals 列（实测 202，原 190）
  // F-750 §2.4 新建格：deps-shell-contract.test.mjs 搬来的三条 RECYCLE_* 闭集成员用例（实测 40），
  // 额度取 brief §2.5 预授的 ≤65，仍严于测试默认档 600。
  'worker/surface/recycle-contract.test.mjs': 65,
  'worker/surface/recycle.git.test.mjs': 350, // F-739 真 git 侧的收尾用例（本来吃默认档 600，登记即变严）；G3 §3.3 两条 detach 实测 347，额度未动
  // F-750 §2.1：10 段形状件搬出 + 换成一条 import 来源行，同笔下调 900→760（实测 759，向上取整到十位）。
  // F-753 §2.3：totals 装配 + F-748 判据集合抽进 contract，同笔下调 760→750（实测 749）。
  'worker/surface/recycle.mjs': 850, // G3 §3.2 扫描不完整闸 + §3.3 HEAD 复检 + §3.4 后扫许可（实测 847，原 750；拦删除的那几行仍全在这格）
  'worker/surface/recycle.test.mjs': 1780 // G3 三形 HEAD 用例 + 真壳/真 ENOTDIR 执法格（实测 1771，原 1600）
}

/** 与 `wc -l` 同口径：文件尾那个换行不额外算一行。 */
function countLines(absPath: string): number {
  const lines = readFileSync(absPath, 'utf8').split('\n')
  return lines.at(-1) === '' ? lines.length - 1 : lines.length
}

/** 递归取 editor/worker/shared 下的 *.{ts,tsx,mjs}，返回相对插件根的 posix 风格路径。 */
function scanSourceFiles(): string[] {
  const found: string[] = []
  const walk = (rel: string): void => {
    for (const entry of readdirSync(resolve(pluginDir, rel), { withFileTypes: true })) {
      const child = `${rel}/${entry.name}`
      if (entry.isDirectory()) walk(child)
      else if (SOURCE_RE.test(entry.name)) found.push(child)
    }
  }
  for (const dir of SCAN_DIRS) if (existsSync(resolve(pluginDir, dir))) walk(dir)
  return found.sort()
}

function budgetFor(rel: string): { limit: number; listed: boolean } {
  const listed = Object.prototype.hasOwnProperty.call(LINE_BUDGETS, rel)
  if (listed) return { limit: LINE_BUDGETS[rel] ?? 0, listed: true }
  return { limit: TEST_RE.test(rel) ? DEFAULT_TEST_BUDGET : DEFAULT_BUDGET, listed: false }
}

/**
 * 超标判定 + 失败文案。真扫与下面的变异自证共用这一个函数，
 * 免得自证用例测的是一份影子逻辑、真闸却是另一份。
 */
function violationOf(rel: string, actual: number, limit: number, listed: boolean): string | null {
  if (actual <= limit) return null
  const head = `${rel} 实测 ${actual} 行 > 额度 ${limit} 行（超出 ${actual - limit} 行）`
  return listed
    ? `${head}；表里的额度只准变严：继续拆模块，要调大必须在评审侧点名`
    : `${head}；它没进预算表（走默认档），新代码超标只能拆模块，不许把默认档调大`
}

/** 幽灵条目判定：预算表里指了磁盘上不存在的文件（改名绕闸、删文件忘删表项）。 */
function ghostEntries(tableKeys: readonly string[], onDisk: (rel: string) => boolean): string[] {
  return tableKeys.filter((rel) => !onDisk(rel))
}

describe('F-726 体积闸：预算表执法', () => {
  it('每个源文件都在自己的额度内（跑测试时读文件，额度不写死在断言里）', () => {
    const offenders: string[] = []
    for (const rel of scanSourceFiles()) {
      const { limit, listed } = budgetFor(rel)
      const violation = violationOf(rel, countLines(resolve(pluginDir, rel)), limit, listed)
      if (violation !== null) offenders.push(violation)
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  it('预算表不许有幽灵条目：键找不到对应文件就红', () => {
    const ghosts = ghostEntries(Object.keys(LINE_BUDGETS), (rel) =>
      existsSync(resolve(pluginDir, rel))
    )
    expect(ghosts, `预算表里这些键在磁盘上找不到文件：${ghosts.join(', ')}`).toEqual([])
  })
})

describe('F-726 体积闸自证：该红的必须红', () => {
  it('表内文件超出定额 → 红，且文案带实测行数 / 额度 / 超出多少', () => {
    const rel = 'editor/board-projection.mjs'
    const limit = LINE_BUDGETS[rel] ?? 0
    const violation = violationOf(rel, limit + 7, limit, true)
    expect(violation).not.toBeNull()
    expect(violation).toContain(`${limit + 7} 行`)
    expect(violation).toContain(`${limit} 行`)
    expect(violation).toContain('超出 7 行')
  })

  it('未进表的文件超默认档 → 红，并点名「只能进表或拆模块，不许调大默认档」', () => {
    const over = violationOf('editor/board-newface.ts', DEFAULT_BUDGET + 1, DEFAULT_BUDGET, false)
    expect(over).not.toBeNull()
    expect(over).toContain('超出 1 行')
    expect(over).toContain('不许把默认档调大')
    expect(
      violationOf('editor/board-newface.test.ts', DEFAULT_TEST_BUDGET, DEFAULT_TEST_BUDGET, false)
    ).toBeNull()
  })

  it('幽灵条目：改了名 / 删了文件却没删表项 → 红', () => {
    const onDisk = new Set(['editor/board.tsx'])
    expect(ghostEntries(['editor/board.tsx'], (rel) => onDisk.has(rel))).toEqual([])
    expect(ghostEntries(['editor/board-renamed.tsx'], (rel) => onDisk.has(rel))).toEqual([
      'editor/board-renamed.tsx'
    ])
  })
})
