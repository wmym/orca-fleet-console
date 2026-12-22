// @vitest-environment happy-dom
/**
 * F-726 第 3 轮 §2.3 的钉子（洞察带那一半）。
 *
 * 九个函数（insightGroup / insightStatRow / 五格 builder / buildInsightBand / buildInsights）从
 * editor/board.tsx 的 mountBoard 闭包搬进 editor/board-insight-band.ts 的 renderInsightBand 之后，
 * 折叠与展开两态画出来的读数必须一个都不变： occupancyTitle 仍只有一份（走 deps 现取现传），
 * 五格的口径没换算法、没加读数、也没把折叠变成筛选。
 *
 * 两态平价 + §2.3.1 的逐字双哈希。期望值全部硬编码自搬前实测（git show 11f334fa 的 board.tsx 与
 * mountBoard 真渲染），不是跑出来的快照。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { REQUESTS } from '../shared/fleet-protocol.mjs'
import { mountBoard } from './board'
import { makeFakeFrameOrca, type FakeFrameOrca } from '../testing/orca-stub'
import type { OrcaFrameApi } from 'orca/frame'

let container: HTMLElement
let fake: FakeFrameOrca
let disposeBoard: (() => void) | null = null

const queryByTestId = (id: string): HTMLElement | null =>
  container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
const byTestId = (id: string): HTMLElement => {
  const node = queryByTestId(id)
  if (node === null) throw new Error(`missing [data-testid="${id}"]`)
  return node
}
const shown = (id: string) => (): boolean => queryByTestId(id) !== null

async function waitUntil(condition: () => boolean, message = '条件迟迟没满足'): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    let ok = false
    try {
      ok = condition()
    } catch {
      ok = false
    }
    if (ok) return
    await new Promise((done) => setTimeout(done, 5))
  }
  throw new Error(message)
}

function task(over: Record<string, unknown>): Record<string, unknown> {
  return {
    projectId: 'p-orca',
    agentKind: 'qodercli 无头',
    base: 'main',
    startedAt: '2026-12-07T10:00:00.000Z',
    updatedAt: '2026-12-07T10:12:00.000Z',
    elapsedMs: 732000,
    timeoutSec: 1800,
    usage: { turns: 24, tokens: 183000 },
    needsYou: null,
    review: null,
    lastEvent: '跑完 vitest orchestration — 42 passed',
    unseen: false,
    ...over
  }
}

const TASKS = [
  task({
    id: 'T-30',
    title: '修 #20832 事件丢失',
    status: 'wait_review',
    lane: 'review',
    usage: { turns: 24, tokens: 99000 }
  }),
  task({
    id: 'T-31',
    title: '修 #24526 文件链接误判',
    status: 'pending_approval',
    lane: 'needs_you',
    needsYou: { kind: 'approve', question: 'base 用 main 还是 dev？' }
  }),
  task({ id: 'T-32', title: 'A 在跑', status: 'running', lane: 'running' }),
  task({ id: 'T-33', title: 'B 暂停', status: 'paused', lane: 'needs_you' }),
  task({ id: 'T-34', title: 'C 排队', status: 'queued', lane: 'queued' }),
  task({ id: 'T-28', title: 'D 完成', status: 'done', lane: 'done' }),
  task({ id: 'T-29', title: 'E 失败', status: 'failed', lane: 'done' })
]

/** 挂一块板并等首帧（洞察带默认折叠，展开态由用例自己点开关）。 */
async function mountBand(): Promise<void> {
  container = document.createElement('div')
  document.body.appendChild(container)
  fake = makeFakeFrameOrca()
  for (const name of Object.values(REQUESTS)) {
    fake.plugin.__setHandler(name, () => {
      if (name === REQUESTS.snapshot)
        return {
          revision: 7,
          tasks: TASKS,
          projects: [{ id: 'p-orca', name: 'orca', active: 2, limit: 3 }]
        }
      return { ok: true }
    })
  }
  disposeBoard = mountBoard(container, fake as unknown as OrcaFrameApi)
  await waitUntil(shown('insights'), '洞察带没画出来')
  await waitUntil(() => queryByTestId('insights-summary') !== null, '折叠态摘要没画出来')
}

afterEach(() => {
  disposeBoard?.()
  disposeBoard = null
  document.body.innerHTML = ''
})

/** 折叠态的一行摘要：label 与读数成对出现，五格顺序就是展开态的五格顺序。 */
function summaryCells(): Array<{ label: string; reading: string; title: string }> {
  const cells = Array.from(
    container.querySelectorAll('[data-testid^="insights-summary-"]')
  ) as HTMLElement[]
  return cells.map((cell, i) => ({
    label: (cell.previousElementSibling?.textContent ?? '').trim(),
    reading: (cell.textContent ?? '').trim(),
    title: cell.getAttribute('title') ?? ''
  }))
}

/** 展开态的每格：段标题 + 读数 + 行 testid 与行文本 + 尾部说明。 */
function groups(): Array<Record<string, unknown>> {
  return Array.from(container.querySelectorAll('section.insight')).map((node) => {
    const group = node as HTMLElement
    return {
      testid: group.getAttribute('data-testid'),
      title: group.getAttribute('title'),
      label: group.querySelector('.insight-label')?.textContent ?? null,
      head: group.querySelector('.insight-head')?.textContent ?? null,
      rows: Array.from(group.querySelectorAll('.insight-row')).map((row) => ({
        testid: (row as HTMLElement).getAttribute('data-testid'),
        text: (row.textContent ?? '').replace(/\s+/g, ' ').trim()
      })),
      notes: Array.from(group.querySelectorAll('.insight-note')).map((note) =>
        (note.textContent ?? '').trim()
      )
    }
  })
}

describe('F-726 洞察带 DOM 平价（从 mountBoard 真入口）', () => {
  it('折叠态：一行摘要五格逐字，展开态的 section 整块缺席（折叠是呈现，不是筛选）', async () => {
    await mountBand()
    expect(byTestId('insights-toggle').textContent).toBe('▸ 洞察')
    expect(byTestId('insights-toggle').getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelectorAll('section.insight')).toHaveLength(0)
    expect(summaryCells()).toEqual([
      {
        label: '失败分类',
        reading: '失败 1可见 7 张',
        title: '口径：与卡片上的失败徽标同一次分类，只统计当前筛选可见的 7 张卡'
      },
      { label: '队列饥饿', reading: '无饥饿记录', title: expect.any(String) },
      { label: '吞吐 / 占用', reading: '当前可见 7 张卡的平均', title: expect.any(String) },
      { label: '底座可用性', reading: '闭集 4· 快照 7 条', title: expect.any(String) },
      { label: '指挥入口', reading: '新建任务与工具栏同一个弹层', title: expect.any(String) }
    ])
    // 折叠不动板面：七张卡照旧画着，泳道计数照旧。
    expect(byTestId('lane-count-done').textContent).toBe('2')
    expect(shown('card-T-29')()).toBe(true)
  })

  it('展开态：五格的行读数与说明逐字，占用行仍与工具栏 meter 同源', async () => {
    await mountBand()
    byTestId('insights-toggle').click()
    await waitUntil(() => container.querySelectorAll('section.insight').length === 5, '展开没落定')
    expect(byTestId('insights-toggle').getAttribute('aria-expanded')).toBe('true')
    expect(queryByTestId('insights-summary')).toBeNull()
    expect(groups()).toEqual([
      {
        testid: 'insight-failures',
        label: '失败分类',
        head: '失败 1可见 7 张',
        title: expect.any(String),
        rows: [{ testid: 'insight-fail-no_evidence', text: '失败（读不出原因）1T-29 失败' }],
        notes: []
      },
      {
        testid: 'insight-starvation',
        label: '队列饥饿',
        head: '无饥饿记录',
        title: expect.any(String),
        rows: [
          {
            testid: null,
            text: '没有项目排队被占满（名额没用完，或没有排队任务）'
          }
        ],
        notes: []
      },
      {
        testid: 'insight-throughput',
        label: '吞吐 / 占用',
        head: '当前可见 7 张卡的平均',
        title: expect.any(String),
        rows: [
          { testid: 'insight-occupancy', text: '占用 2/3运行中 + 待审 / 名额' },
          { testid: 'insight-usage-turns', text: '平均轮次 24（7 条中 7 条有读数）' },
          { testid: 'insight-usage-tokens', text: '平均 token 171000（7 条中 7 条有读数）' }
        ],
        notes: []
      },
      {
        testid: 'insight-bases',
        label: '底座可用性',
        head: '闭集 4· 快照 7 条',
        title: expect.any(String),
        rows: [
          { testid: 'insight-kind-qoder', text: '未验证QoderCliqoder快照里没有该底座的任务' },
          {
            testid: 'insight-kind-qoder-cli',
            text: '未验证QoderCli 无头qoder-cli快照里没有该底座的任务'
          },
          {
            testid: 'insight-kind-claude-code',
            text: '未验证Claude Codeclaude-code快照里没有该底座的任务'
          },
          {
            testid: 'insight-kind-qoder-cn',
            text: '未验证QoderCli CNqoder-cn快照里没有该底座的任务'
          },
          { testid: 'insight-kind-unknown', text: '闭集之外：qodercli 无头（7 条）' }
        ],
        notes: [
          '只有三档：未验证 / 最近一次成功 / 最近一次失败。没有第四档——再细的结论要宿主可用性通道，插件侧没有。'
        ]
      },
      {
        testid: 'insight-commands',
        label: '指挥入口',
        head: '新建任务与工具栏同一个弹层',
        title:
          '全部走既有请求面：建单 fleet.createTask，注入 / 聚焦 / 批准 / 驳回 fleet.action——本单不新增通道',
        rows: [],
        notes: [
          '注入：running / paused / failed 的卡片钮直接开抽屉，文本在抽屉里输。聚焦终端：抽屉里按 paneKey 给。'
        ]
      }
    ])
    expect(byTestId('concurrency').getAttribute('title')).toBe(
      byTestId('insight-occupancy')?.getAttribute('title') ?? ''
    )
  })

  it('来回折叠一次，五格读数原样回来（摘要只读展开态的 .insight-head，没有第二套计算）', async () => {
    await mountBand()
    const before = JSON.stringify(summaryCells())
    byTestId('insights-toggle').click()
    await waitUntil(() => container.querySelectorAll('section.insight').length === 5)
    const heads = groups().map((g) => g.head)
    byTestId('insights-toggle').click()
    await waitUntil(() => queryByTestId('insights-summary') !== null)
    expect(JSON.stringify(summaryCells())).toBe(before)
    expect(summaryCells().map((c) => c.reading)).toEqual(
      heads.map((h) => (h ?? '').replace(/\s+/g, ' ').trim())
    )
  })

  it('格子里的「新建任务」开的是工具栏那个弹层，不是第二个表单', async () => {
    await mountBand()
    byTestId('insights-toggle').click()
    await waitUntil(() => container.querySelectorAll('section.insight').length === 5)
    byTestId('insight-command-create').click()
    await waitUntil(shown('new-task-modal'), '建单弹层没开')
    expect(byTestId('new-task-title').getAttribute('data-testid')).toBe('new-task-title')
  })
})

describe('F-726 §2.3.1 洞察带逐字搬运证明', () => {
  /**
   * 搬前基线 = 立项 tip 11f334fa 的 board.tsx 里那九个 mountBoard 闭包内的箭头函数。
   * 区间刻意从 `=>` 之后的第一个 `{` 起算、只到配对的 `}` 之前：签名改成 (snapshot, deps) 是
   * 搬家本身要做的改动，把它算进区间就会报一次假漂移（上一轮评审侧就是这么误判过一次）。
   * 于是「逐字」拆成两条互补的哈希，排版是搬家唯一合法的差异——
   * - LOGIC：掐掉全部空白的正文（缩进 / 折行 / 空行不进哈希，逻辑动一个字就红）；
   * - COPY：正文里的字符串与模板字面量原样逐行拼接（文案里多一个空格也红）。
   */
  const VERBATIM: Array<{ name: string; chars: number; logic: string; copy: string }> = [
    {
      name: 'insightGroup',
      chars: 329,
      logic: '293c86c39c31b9c422d9b4a014721e4df77b244d8bf8fd212de882f10baeeb58',
      copy: '7ef705654ba7dabb6fedc822abc9bef4db17e846209aa19df43c7cf980e29ab9'
    },
    {
      name: 'insightStatRow',
      chars: 225,
      logic: '5f44c884917db1f1bf1dd301b9891898f992d804f6fcd10cc59f6dace7d95627',
      copy: '2e340ff283a177d4b197af06a833198513f86b9f6b0ddd1a1edd622056a04217'
    },
    {
      name: 'buildFailureInsight',
      chars: 1383,
      logic: 'd8b87d2726d96d694f679b23374f54d87be961f05a7b0689c3aa28040035fac2',
      copy: '63862d28cb94f6af3e1cb4597f0f66e8ea3e1075a7197acbe391e37ab4c6f411'
    },
    {
      name: 'buildStarvationInsight',
      chars: 919,
      logic: '9fd7ed2568b7287b37a27645fb8bc24c0ad43e6b4d2522d9598796d0d57a948e',
      copy: '63267854fb50764cb2286a9bd20058d3fdeeb5d4327c9b833e284a97e2ab89e7'
    },
    {
      name: 'buildThroughputInsight',
      chars: 1262,
      logic: 'e8d2d3e5efae84c9eaff0cec40eb1274e5f7429ad442367bd92ab74d1bfafaec',
      copy: '8d2099c1530595537d555e65e0b39fceea00f4f20b3961f35adad81de7eba829'
    },
    {
      name: 'buildBaseInsight',
      chars: 1939,
      logic: 'd201dd065765ca4541f63e999fdf8f2d446c8ab87bbee430fd7cca1bcaa3c53c',
      copy: 'ac9deb0d75bedaa2776a9fd2f6fe100d63ad5b6e47fcd22b52be09c265b7f220'
    },
    {
      name: 'buildCommandInsight',
      chars: 542,
      logic: '98cc44f0450803cdff29bd9943bcdeb031a3f34ff6fb6bfe6059114e1f08c423',
      copy: '2e71487042f613ebb65c5deda281a211cf47606dd03f685bb4e886e2b3290a38'
    },
    {
      name: 'buildInsightBand',
      chars: 1183,
      logic: '703b04786b71c29e3682afff34371185c192582ee8481e5f51f557c4700fc4b3',
      copy: 'a452c282432e7d7926ef4d89b8ccbebbfd2ca08733287557074a2e00bf905b4b'
    },
    {
      name: 'buildInsights',
      chars: 249,
      logic: '57741e31ba9d2626a39235e7cb48a80cd1deae25772f26e1c4108fd555c890a0',
      copy: '1b74f59d325c5a410d84ebd5d648d4b6990ea8a8ac85717d03aa4cee1dbf3112'
    }
  ]

  it('九段函数体逐字相等：LOGIC 与 COPY 两条哈希都对得上搬前基线', () => {
    const band = moduleSource('board-insight-band.ts')
    for (const want of VERBATIM) {
      const body = functionBody(band, `const ${want.name} =`)
      const logic = stripSpace(body)
      expect(logic, want.name).toHaveLength(want.chars)
      expect(sha256(logic), want.name).toBe(want.logic)
      expect(sha256(stringLiterals(body)), want.name).toBe(want.copy)
    }
  })

  it('board.tsx 只剩调用点：九个声明都走了，import 与 renderInsightBand 各一处', () => {
    const source = moduleSource('board.tsx')
    for (const want of VERBATIM) {
      expect(source.includes(`const ${want.name} =`), want.name).toBe(false)
    }
    expect(source).toMatch(/import \{[^}]*renderInsightBand[^}]*\} from '\.\/board-insight-band'/)
    expect(source.match(/renderInsightBand\(/g) ?? []).toHaveLength(1)
  })

  it('occupancyTitle 留在 board.tsx 且逐字未改，新模块只接 deps 不再抄一份', () => {
    const stayed = functionBody(moduleSource('board.tsx'), 'const occupancyTitle =')
    expect(stripSpace(stayed)).toHaveLength(180)
    expect(sha256(stripSpace(stayed))).toBe(
      '3fa1ff8d3bd71526c0e2a30adab0292643a8b97d5894095e915202c866978414'
    )
    expect(sha256(stringLiterals(stayed))).toBe(
      '8cab439189f1472d7fb985a2fc2670b2f3363028ec83a18de01f16454d411c09'
    )
    const band = moduleSource('board-insight-band.ts')
    expect(band.includes('const occupancyTitle =')).toBe(false)
    expect(band.includes('occupancyTitle(board)')).toBe(true)
    // 工具栏那条 meter 仍现算：搬走洞察带没顺手把它一起抄过去。
    expect(moduleSource('board.tsx').includes('occupancyTitle(board)')).toBe(true)
  })
})

function moduleSource(rel: string): string {
  return readFileSync(resolve(import.meta.dirname, rel), 'utf8').replace(/\r\n/g, '\n')
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** 箭头函数体：形参表配平后第一个 `=>` 之后的第一个 `{`，到与之配对的 `}` 之前。 */
function functionBody(source: string, anchor: string): string {
  const at = source.indexOf(anchor)
  if (at === -1) throw new Error(`找不到声明：${anchor}`)
  const open = source.indexOf('(', at + anchor.length)
  let depth = 0
  let i = open
  for (; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) break
    }
  }
  const brace = source.indexOf('{', source.indexOf('=>', i))
  let nested = 0
  let j = brace
  for (; j < source.length; j += 1) {
    const ch = source[j]
    if (ch === '{') nested += 1
    else if (ch === '}') {
      nested -= 1
      if (nested === 0) break
    }
  }
  if (j >= source.length) throw new Error(`${anchor} 没配对到收尾的 }`)
  return source.slice(brace + 1, j)
}

/** 掐掉全部空白：搬家只许改排版，于是排版不进哈希。 */
function stripSpace(body: string): string {
  return body.replace(/\s+/g, '')
}

/** 正文里的字符串与模板字面量，原样逐行拼接——文案的空白与内容一起进哈希。 */
function stringLiterals(body: string): string {
  return (body.match(/'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g) ?? []).join('\n')
}
