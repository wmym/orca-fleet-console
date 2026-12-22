// @vitest-environment happy-dom
/**
 * F-726 第 2 轮 §2.3 的钉子（run-chain 那一半）。
 *
 * buildRunChainBlock 从 editor/board.tsx 搬到 editor/board-run-chain.ts 之后，抽屉「轮次」区
 * 画出来的那块链必须一个读数都不变。本文件钉三件事：
 * 1. **DOM 平价**：loading / 有链 / run-anchor-lost 三档（外加空链与失败两档），全部从
 *    mountBoard 真入口 + 假宿主驱动，只走 data-testid 与 textContent，不钉任何行号；
 * 2. **逐字搬运证明**：新模块里那段函数体的 sha256 等于搬前基线；
 * 3. **F-718 无状态闸**：两个新模块的静态扫描（本单的执法点，变异 (b) 就是来验它的）。
 *
 * 期望值全是搬前实测读数的硬编码，不是跑出来的快照——搬运改了任何一个字节就得红。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { REQUESTS } from '../shared/fleet-protocol.mjs'
import { mountBoard, runGroupsOf as runGroupsOfFromBoard } from './board'
import { RUN_WINDOW_EVENTS, runGroupsOf as runGroupsOfFromModule } from './board-run-chain'
import { makeFakeFrameOrca, type FakeFrameOrca } from '../testing/orca-stub'
import type { OrcaFrameApi } from 'orca/frame'

/** 链区那条「链与事件流不是同一份账」的固定文案。 */
const CHAIN_CAVEAT =
  '这条链按 store 的原始记录取，不经过板面的事件窗口与内容折叠，可能出现上面事件流里没有的事件。'
/** 审计图例（条数写死在各用例的期望里）。 */
const auditLegend = (count: number): string =>
  `含任务级审计：下面 ${count} 条标「任务级审计」的条目不属于这一轮——` +
  'audit 行没有 run 归属，worker 按任务全量并入。'
const ANCHOR_LOST =
  '链里有 2 条会话失效审计（resume.session_lost / session.displaced）：' +
  '锚点已失效（D84：续跑未接上原会话）。audit 行没有 run 归属，不能确定这属于上面哪一轮，' +
  '所以锚点那一列不据此改写。这里也不复述审计正文——它兜底成紧凑 JSON，会把 paneKey 一起抖到屏上。'
const AUDIT_TAG_TITLE = 'audit 行没有 run 归属，按任务全量并入，不属于这一轮'
/** r-2 这一轮在窗口里没有 launched → 锚点那一列的常态档，链里的失效审计不许改写它。 */
const ANCHOR_NO_LAUNCH = '这一轮在本窗口里没有 launched 记录，看不出会话锚点'

/** 带轮次归属的事件流（新→旧）：轮次区只从 task.events 归并，不新增请求面。 */
const EVENTS = [
  { kind: 'output', text: '最新一条', at: '2026-12-07T10:09:00.000Z', runId: 'r-2' },
  { kind: 'transition', text: 'r1 里的迁移', at: '2026-12-07T10:06:00.000Z', runId: 'r-1' }
]

/** 有链档：两条本轮事件 + 一条与会话无关的任务级审计。 */
const MIXED_CHAIN = [
  { at: '2026-12-07T10:09:00.000Z', kind: 'output', source: 'event', text: '最新一条' },
  { at: '2026-12-07T10:07:00.000Z', kind: 'transition', source: 'event', text: 'r2 里的迁移' },
  { at: '2026-12-07T10:04:00.000Z', kind: 'circuit_open', source: 'audit', text: '连续失败开闸' }
]

/** run-anchor-lost 档：两条会话失效审计（kind 取 SESSION_AUDIT_KINDS 的字面量）。 */
const LOST_CHAIN = [
  { at: '2026-12-07T10:09:00.000Z', kind: 'output', source: 'event', text: '最新一条' },
  {
    at: '2026-12-07T10:04:00.000Z',
    kind: 'resume.session_lost',
    source: 'audit',
    text: 'oldSessionId=s-1 paneKey=p-1'
  },
  {
    at: '2026-12-07T10:03:00.000Z',
    kind: 'session.displaced',
    source: 'audit',
    text: '被新会话顶掉'
  }
]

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
const text = (id: string): string | null => queryByTestId(id)?.textContent ?? null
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

/**
 * 那块链的**整组读数**——平价断言只认这一份。时间列按 `HH:mm` 归一（本地时区，跨机不同），
 * 其余一律逐字；三档之外的行级读数（rows）也一起进这一份，防止「只断言有、不断言序」。
 */
function chainReadings(): Record<string, unknown> {
  const box = byTestId('run-chain')
  return {
    head: box.querySelector('.run-chain-head')?.textContent ?? null,
    chainNote: text('run-chain-note'),
    auditLegend: text('run-audit-note'),
    anchorLost: text('run-anchor-lost'),
    loading: text('run-chain-loading'),
    error: text('run-chain-error'),
    errorRole: queryByTestId('run-chain-error')?.getAttribute('role') ?? null,
    empty: text('run-chain-empty'),
    rows: Array.from(box.querySelectorAll('.events > .event')).map((row) => {
      const tag = row.querySelector('[data-testid="run-audit-tag"]')
      return {
        time: /^\d{2}:\d{2}$/.test(row.querySelector('.event-time')?.textContent ?? '')
          ? 'HH:mm'
          : '—',
        msg: row.querySelector('.msg')?.textContent ?? '',
        auditTag: tag?.textContent ?? null,
        auditTitle: tag?.getAttribute('title') ?? null
      }
    })
  }
}

/** 挂一块带轮次的板并点开 r-2；run 级 fleet.why 的返回由每条用例自己定。 */
async function openRunChain(runWhy: (input: unknown) => unknown): Promise<void> {
  container = document.createElement('div')
  document.body.appendChild(container)
  fake = makeFakeFrameOrca()
  for (const name of Object.values(REQUESTS)) {
    fake.plugin.__setHandler(name, (input) => {
      if (name === REQUESTS.snapshot) {
        return {
          revision: 7,
          tasks: [
            {
              id: 'T-1',
              title: '看轮次',
              status: 'running',
              lane: 'running',
              projectId: 'p-orca',
              agentKind: 'qoder',
              base: 'main',
              branch: 'agent/T-1',
              worktreeName: 'agent-T-1',
              startedAt: '2026-12-07T10:00:00.000Z',
              updatedAt: '2026-12-07T10:12:00.000Z',
              elapsedMs: 732000,
              timeoutSec: 1800,
              usage: { turns: 4, tokens: 1000 },
              needsYou: null,
              review: null,
              lastEvent: 'output: 最新一条',
              unseen: false,
              events: EVENTS
            }
          ],
          projects: [{ id: 'p-orca', name: 'orca', active: 1, limit: 3 }]
        }
      }
      if (name === REQUESTS.why) {
        const call = (input ?? {}) as Record<string, unknown>
        return 'runId' in call ? runWhy(call) : { taskId: 'T-1', chain: [] }
      }
      if (name === REQUESTS.diff) return { pages: 1, page: 1, lines: 0, patch: '' }
      if (name === REQUESTS.command) {
        return { ok: true, command: 'fleet.cleanup', message: '', path: null }
      }
      if (name === REQUESTS.githubTokenStatus) {
        return {
          ok: true,
          key: 'github_token',
          configured: true,
          state: 'present',
          length: 40,
          protection: 'os-keyring',
          setAt: '2026-12-09T06:30:00.000Z',
          setAtSource: 'orca.storage'
        }
      }
      return { ok: true }
    })
  }
  disposeBoard = mountBoard(container, fake as unknown as OrcaFrameApi)
  await waitUntil(shown('card-T-1'), '卡片没出来')
  byTestId('card-T-1').click()
  await waitUntil(shown('runs'), '轮次区没出来')
  byTestId('run-r-2').click()
}

function unmount(): void {
  disposeBoard?.()
  disposeBoard = null
  document.body.innerHTML = ''
}

afterEach(unmount)

describe('F-726 run-chain DOM 平价（从 mountBoard 真入口）', () => {
  it('loading 档：链区先立起来，只有「加载中…」，图例与失效档都不出现', async () => {
    await openRunChain(() => new Promise(() => {}))
    await waitUntil(shown('run-chain-loading'), '链区没进 loading')
    expect(chainReadings()).toEqual({
      head: '轮 r-2 的决策链',
      chainNote: CHAIN_CAVEAT,
      auditLegend: null,
      anchorLost: null,
      loading: '加载中…',
      error: null,
      errorRole: null,
      empty: null,
      rows: [{ time: '—', msg: '加载中…', auditTag: null, auditTitle: null }]
    })
  })

  it('有链档：行序 / 逐条审计标签 / 图例 / 时间列格式，一个读数不许多也不许少', async () => {
    await openRunChain(() => ({ taskId: 'T-1', chain: MIXED_CHAIN }))
    await waitUntil(() => (text('run-chain') ?? '').includes('r2 里的迁移'), '链没落屏')
    expect(chainReadings()).toEqual({
      head: '轮 r-2 的决策链',
      chainNote: CHAIN_CAVEAT,
      auditLegend: auditLegend(1),
      anchorLost: null,
      loading: null,
      error: null,
      errorRole: null,
      empty: null,
      rows: [
        { time: 'HH:mm', msg: 'output：最新一条', auditTag: null, auditTitle: null },
        { time: 'HH:mm', msg: 'transition：r2 里的迁移', auditTag: null, auditTitle: null },
        {
          time: 'HH:mm',
          msg: 'circuit_open：连续失败开闸',
          auditTag: '任务级审计',
          auditTitle: AUDIT_TAG_TITLE
        }
      ]
    })
  })

  it('run-anchor-lost 档：失效计数独立成一条，且不改写锚点那一列的常态文案', async () => {
    await openRunChain(() => ({ taskId: 'T-1', chain: LOST_CHAIN }))
    await waitUntil(shown('run-anchor-lost'), '失效档没出来')
    expect(chainReadings()).toEqual({
      head: '轮 r-2 的决策链',
      chainNote: CHAIN_CAVEAT,
      auditLegend: auditLegend(2),
      anchorLost: ANCHOR_LOST,
      loading: null,
      error: null,
      errorRole: null,
      empty: null,
      rows: [
        { time: 'HH:mm', msg: 'output：最新一条', auditTag: null, auditTitle: null },
        {
          time: 'HH:mm',
          msg: 'resume.session_lost：oldSessionId=s-1 paneKey=p-1',
          auditTag: '任务级审计',
          auditTitle: AUDIT_TAG_TITLE
        },
        {
          time: 'HH:mm',
          msg: 'session.displaced：被新会话顶掉',
          auditTag: '任务级审计',
          auditTitle: AUDIT_TAG_TITLE
        }
      ]
    })
    const lost = byTestId('run-anchor-lost')
    expect(lost.className).toBe('run-note ungroupable')
    // 失效那一行只数条，不复述审计正文（paneKey 不许被抖到屏上）。
    expect(lost.textContent).not.toContain('p-1')
    // 两边不互相替代：锚点那一列照旧念「没有 launched 记录」。
    expect(byTestId('run-anchor-r-2').textContent).toBe(ANCHOR_NO_LAUNCH)
  })

  it('空链与请求失败各留自己那一行，两档不串用', async () => {
    await openRunChain(() => ({ taskId: 'T-1', chain: [] }))
    await waitUntil(shown('run-chain-empty'), '空态没出来')
    expect(chainReadings().empty).toBe('这一轮暂无记录')
    expect(chainReadings().error).toBe(null)
    unmount()

    await openRunChain(() => {
      throw new Error('worker 没起')
    })
    await waitUntil(shown('run-chain-error'), '失败档没出来')
    expect(chainReadings().error).toBe('worker 没起')
    expect(chainReadings().errorRole).toBe('alert')
    expect(chainReadings().empty).toBe(null)
  })
})

describe('F-726 §2.3.1 run-chain 逐字搬运证明', () => {
  const ANCHOR = 'const buildRunChainBlock ='
  const CLOSER = '): HTMLDivElement => {'

  /**
   * 搬前基线：立项 tip d12a4bc3 的 board.tsx 里那 69 行函数体。闭包体提到模块顶层之后 oxfmt 会按
   * 新的可用宽度重排折行，所以「逐字」拆成两条互补的哈希——排版是搬家唯一合法的差异：
   * - LOGIC_SHA：掐掉全部空白的正文（缩进 / 折行 / 空行都不进哈希，逻辑动一个字就红）；
   * - COPY_SHA：正文里的字符串与模板字面量原样逐行拼接（文案里多一个空格也红）。
   */
  const LOGIC_CHARS = 2192
  const LOGIC_SHA = 'aa026db20d2bd732c89b38c1a0fa5314fc20877e3c64e46388a6cab9b81b0eb2'
  const COPY_SHA = 'c005c6d5590ac296f4f979078a9ee2b45510e9f3c21e36345df5b6593b299efb'

  it('board-run-chain.ts 里那段函数体与搬前逐字相等，一个字节都不许多也不许少', () => {
    const body = functionBody(moduleSource('board-run-chain.ts'), ANCHOR, CLOSER)
    const logic = stripSpace(body)
    expect(logic).toHaveLength(LOGIC_CHARS)
    expect(sha256(logic)).toBe(LOGIC_SHA)
    expect(sha256(stringLiterals(body))).toBe(COPY_SHA)
  })

  it('board.tsx 只剩 import 与调用点，不再自带这段的副本', () => {
    const source = moduleSource('board.tsx')
    expect(source.includes(ANCHOR)).toBe(false)
    expect(importBindings(source, './board-run-chain')).toEqual(
      expect.arrayContaining(RUN_CHAIN_IMPORTS)
    )
    expect(exportBindings(source, './board-run-chain')).toContain('SESSION_AUDIT_KINDS')
    expect(source.match(/buildRunChainBlock\(runChain\)/g) ?? []).toHaveLength(1)
  })
})

/**
 * F-726 第 5 轮 §2.1：轮次归并族七个成员从 board.tsx 的 0-indent 层并入本模块。基线是立项 tip
 * `5568e779` 的 board.tsx:521-657（board.tsx 与工作树逐字相同，位点见该 PRD §2.1），哈希在这份
 * base 上现算。平铺声明（`RUN_WINDOW_EVENTS = 20` 与单行联合类型）没有 `{` 可配对，所以走
 * statementOf 取声明行里 `=` 之后的部分，其余五个沿用「签名后第一个 `{` 起算」的 functionBody 口径。
 */
const RUN_GROUP_VERBATIM = [
  {
    name: 'RUN_WINDOW_EVENTS',
    flat: 'export const RUN_WINDOW_EVENTS',
    logicChars: 2,
    logicSha: 'f5ca38f748a1d6eaf726b8a42fb575c3c71f1864a8143301782de13da2d9202b',
    copySha: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  },
  {
    name: 'RunSessionState',
    flat: 'type RunSessionState',
    logicChars: 46,
    logicSha: 'a0e7cc922acf5fdf06c37a239d4aa29909e4fed0ef234f996af8548ca34dee1f',
    copySha: '0be82eb1d24e496df6f420a050b8b4712db9d32696834a3d9fda724ce6409459'
  },
  {
    name: 'RunGroup',
    anchor: 'type RunGroup',
    closer: '= {',
    logicChars: 56,
    logicSha: '1e77834d6c07b4521bfaf93d8e78a20b0438abafe243729d3b1dacf3f434aa67',
    copySha: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  },
  {
    name: 'RUN_SESSION_TEXT',
    anchor: 'const RUN_SESSION_TEXT',
    closer: 'Object.freeze({',
    logicChars: 149,
    logicSha: '95cb2f474fe6b08003fc7001ab54ec284a599b23e584d1c5496172edba717a01',
    copySha: '478046dcd0d7656599d4af5d27b2aad400fd2ff515a7f3d59a89e51e424cd2a1'
  },
  {
    name: 'runGroupsOf',
    anchor: 'function runGroupsOf',
    closer: '} {',
    logicChars: 1444,
    logicSha: 'd295bddb35b7c4e6741234e4e26c78c7b02ea5095935a0a8e4d9dc5692740cf8',
    copySha: 'fff159da1cf9b353265b47fa6aed8676a0048ccd0397c5c742f282065dc2e90d'
  },
  {
    name: 'shortSessionId',
    anchor: 'function shortSessionId',
    closer: ': string {',
    logicChars: 64,
    logicSha: '5ef7b752ecc03273b24973ceb7f397daed73e529327694ad33426be10fdbf252',
    copySha: 'c285064a3483bf32f4a4cc352a9da84d2fe79aab6782346d3bced663886cad17'
  },
  {
    name: 'buildRunAnchorRow',
    anchor: 'function buildRunAnchorRow',
    closer: ': HTMLElement {',
    logicChars: 432,
    logicSha: 'd735406217e3bb31bab1cf27addb26c92b11d5b5c73a3453c58b7d86452389f6',
    copySha: '3349441259a58dab632d2fe576e0eea88b22cf50ab999f39c49a3fd4bc3ac6b2'
  }
]

/**
 * board.tsx 该从 './board-run-chain' 拿到的绑定清单。RUN_WINDOW_EVENTS 与 runGroupsOf 在这里
 * 是**双份**：既被本地抽屉消费（board.tsx 的 buildDrawer），又被 re-export 给 './board' 的
 * 测试消费点——`export { X } from` 不产生本地绑定，所以少一条 import 抽屉就直接引用不到。
 */
const RUN_CHAIN_IMPORTS = [
  'RUN_WINDOW_EVENTS',
  'buildRunAnchorRow',
  'buildRunChainBlock',
  'buildWhyRow',
  'runGroupsOf',
  'shortSessionId',
  'WhyViewState'
]
const RUN_CHAIN_EXPORTS = ['RUN_WINDOW_EVENTS', 'SESSION_AUDIT_KINDS', 'runGroupsOf']

describe('F-726 第 5 轮 §2.1 轮次归并族逐字搬运证明', () => {
  for (const entry of RUN_GROUP_VERBATIM) {
    it(`${entry.name} 与搬前逐字相等（LOGIC + COPY 双哈希）`, () => {
      const source = moduleSource('board-run-chain.ts')
      const body =
        'flat' in entry
          ? statementOf(source, entry.flat as string)
          : functionBody(source, entry.anchor as string, entry.closer as string)
      const logic = stripSpace(body)
      expect(logic, `${entry.name} 去空白后的正文字符数`).toHaveLength(entry.logicChars)
      expect(sha256(logic), `${entry.name} LOGIC_SHA`).toBe(entry.logicSha)
      expect(sha256(stringLiterals(body)), `${entry.name} COPY_SHA`).toBe(entry.copySha)
    })
  }

  it('board.tsx 七个成员一个副本都不带，doc 注释也没留下半截', () => {
    const source = moduleSource('board.tsx')
    for (const anchor of [
      'export const RUN_WINDOW_EVENTS',
      'type RunSessionState',
      'type RunGroup',
      'const RUN_SESSION_TEXT',
      'function runGroupsOf',
      'function shortSessionId',
      'function buildRunAnchorRow'
    ]) {
      expect(source.includes(anchor), `board.tsx 仍自带 ${anchor}`).toBe(false)
    }
    // 跟着走的 doc：这些句子只在搬前的 521-657 区间里出现过，留在 board.tsx 就是搬了个半截。
    for (const phrase of [
      '归并去重 runId',
      '档位拆分见 S5d',
      '锚点 id 的显示截断',
      'observer 投影进快照的事件条数上限'
    ]) {
      expect(source.includes(phrase), `board.tsx 还剩 ${phrase} 的 doc 残段`).toBe(false)
    }
  })

  it('board.tsx 的 import / re-export 绑定清单正好是这七个成员该有的那份', () => {
    const source = moduleSource('board.tsx')
    expect(importBindings(source, './board-run-chain')).toEqual([...RUN_CHAIN_IMPORTS].sort())
    expect(exportBindings(source, './board-run-chain')).toEqual([...RUN_CHAIN_EXPORTS].sort())
  })

  it('抽屉的两个调用点与两个本地读数都还在 board.tsx，一个不多一个不少', () => {
    const source = moduleSource('board.tsx')
    expect(source.match(/buildRunAnchorRow\(group\)/g) ?? []).toHaveLength(1)
    expect(source.match(/map\(shortSessionId\)/g) ?? []).toHaveLength(1)
    expect(source.match(/runGroupsOf\(task\.events\)/g) ?? []).toHaveLength(1)
    expect(source.match(/\$\{RUN_WINDOW_EVENTS\} 条事件/g) ?? []).toHaveLength(1)
  })

  it('呈现平价：board.tsx 的 re-export 与 board-run-chain.ts 是同一个函数对象', () => {
    // 三态与五档锚点的行为口径由 board-run.test.tsx / board-session.test.tsx 从 './board' 打，
    // 它们拿到的就是这条 re-export，所以这里只钉「同一个对象」，不重述判据。
    expect(runGroupsOfFromBoard).toBe(runGroupsOfFromModule)
    expect(RUN_WINDOW_EVENTS).toBe(20)
  })
})

describe('F-718 §2.3.2 无状态闸（本单的执法点）', () => {
  const NEW_MODULES = [
    'board-run-chain.ts',
    'board-token-modal.ts',
    'board-insight-band.ts',
    'board-task-modals.ts',
    'board-event-text.ts',
    'board-card-actions.ts',
    'board-status-styles.ts'
  ]

  it('七个新模块剥注释后：无模块级 let/var、无定时器、无 storage 读写、不读 secrets、不 import ./board', () => {
    const offenders: string[] = []
    for (const rel of NEW_MODULES) {
      const code = stripComments(moduleSource(rel))
      const mutable = moduleLevelMutables(code)
      if (mutable.length > 0) offenders.push(`${rel} 模块级可变绑定：${mutable.join(', ')}`)
      if (
        /\bsetTimeout\s*\(|\bsetInterval\s*\(|\bclearTimeout\s*\(|\bclearInterval\s*\(/.test(code)
      ) {
        offenders.push(`${rel} 出现了定时器`)
      }
      if (
        /localStorage|sessionStorage|indexedDB|\.storage\b|writeFile|createWriteStream/.test(code)
      ) {
        offenders.push(`${rel} 出现了 storage 读写`)
      }
      if (/\bsecrets\b/.test(code)) offenders.push(`${rel} 触碰了 secrets`)
      if (/from\s+['"]\.\/board['"]/.test(code)) offenders.push(`${rel} import 了 ./board`)
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  it('闸的判据不是影子逻辑：模块级 let / import ./board / storage 都能被抓出来', () => {
    expect(moduleLevelMutables('export let drift = 0')).toEqual(['drift'])
    expect(moduleLevelMutables(stripComments('let draft = 1'))).toEqual(['draft'])
    expect(moduleLevelMutables('const ok = 1\nfunction f(): void {\n  let inner = 2\n}')).toEqual(
      []
    )
    expect(/from\s+['"]\.\/board['"]/.test("import { el } from './board'")).toBe(true)
    expect(/from\s+['"]\.\/board['"]/.test("import { BOARD_CSS } from './board-css'")).toBe(false)
    expect(
      /localStorage|sessionStorage|indexedDB|\.storage\b/.test('localStorage.setItem(k, v)')
    ).toBe(true)
  })
})

function moduleSource(rel: string): string {
  return readFileSync(resolve(import.meta.dirname, rel), 'utf8').replace(/\r\n/g, '\n')
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 函数体：签名 `{` 之后到与之配对的 `}` 之前的全部文本（锚点是声明，closer 是返回类型那段）。 */
function functionBody(source: string, anchor: string, closer: string): string {
  const at = source.indexOf(anchor)
  if (at === -1) throw new Error(`找不到声明：${anchor}`)
  const open = source.indexOf(closer, at) + closer.length - 1
  let depth = 0
  let i = open
  for (; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) break
    }
  }
  if (i >= source.length) throw new Error(`${anchor} 没配对到收尾的 }`)
  return source.slice(open + 1, i)
}

/** 平铺声明（`const X = 20` / 单行联合类型）没有 `{` 可配对，取声明行 `=` 之后的部分。 */
function statementOf(source: string, anchor: string): string {
  const at = source.indexOf(anchor)
  if (at === -1) throw new Error(`找不到声明：${anchor}`)
  const line = source.slice(at, source.indexOf('\n', at))
  const eq = line.indexOf('=')
  if (eq === -1) throw new Error(`${anchor} 那一行没有赋值号`)
  return line.slice(eq + 1)
}

/**
 * board.tsx 从某模块 import / re-export 的**绑定名清单**（`type` 前缀擦掉后排序）。
 * 刻意只认 import / export 语句本身：裸名正则会把注释里提一句符号也算成绑定，将来加句
 * 说明就假红（第 4 轮 `1e66c5e5` 的教训）。
 */
function importBindings(source: string, from: string): string[] {
  return namedBindings(source, 'import', from)
}

function exportBindings(source: string, from: string): string[] {
  return namedBindings(source, 'export', from)
}

function namedBindings(source: string, keyword: string, from: string): string[] {
  const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const hit = new RegExp(`^${keyword} \\{([^}]*)\\} from '${escaped}'`, 'm').exec(source)
  if (hit === null) throw new Error(`board.tsx 没有 ${keyword} { ... } from '${from}'`)
  return (hit[1] ?? '')
    .split(',')
    .map((name) => name.trim().replace(/^type\s+/, ''))
    .filter((name) => name !== '')
    .sort()
}

/** 掐掉全部空白：搬家只许改排版，于是排版不进哈希。 */
function stripSpace(body: string): string {
  return body.replace(/\s+/g, '')
}

/** 正文里的字符串与模板字面量，原样逐行拼接——文案的空白与内容一起进哈希。 */
function stringLiterals(body: string): string {
  return (body.match(/'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g) ?? []).join('\n')
}

/** 模块级（零缩进）的 let/var 声明名——函数体内部缩过的不算，那本来就是闭包外的局部量。 */
function moduleLevelMutables(code: string): string[] {
  const found: string[] = []
  for (const line of code.split('\n')) {
    const match = /^(?:export\s+)?(?:let|var)\s+([A-Za-z_$][\w$]*)/.exec(line)
    if (match !== null && match[1] !== undefined) found.push(match[1])
  }
  return found
}

/** 去注释（块注释与整行 //），静态扫描只看代码。 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}
