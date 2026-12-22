// @vitest-environment happy-dom
/**
 * F-726 第 2 轮 §2.3 的钉子（token 弹层那一半）。
 *
 * buildTokenRow + buildTokenModal 从 editor/board.tsx 搬到 editor/board-token-modal.ts、改成
 * `buildTokenModal(snapshot, deps)` 之后，弹层画出来的读数必须一个都不变——尤其是那条**接缝**：
 * 草稿的权威副本仍在 board.tsx 的 mount 闭包里（E1 凭据纪律），新模块每次渲染现取现传、写回走
 * deps，所以「输入中遇到重绘」必须仍然保住已贴的内容，而提交/卸载后闭包与 DOM 都得是空的。
 *
 * 三档平价 + 接缝回归 + §2.3.1 的逐字 sha256。期望值全部硬编码自搬前实测，不是跑出来的快照。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { REQUESTS } from '../shared/fleet-protocol.mjs'
import { mountBoard } from './board'
import { makeFakeFrameOrca, type FakeFrameOrca } from '../testing/orca-stub'
import type { OrcaFrameApi } from 'orca/frame'

/** 只用来断言「它没出现在不该出现的地方」，从不拿它比对内容。 */
const FAKE_TOKEN = `ghp_${'faketokenvalue'.repeat(4)}`
const STATUS_PAYLOAD = {
  ok: true,
  key: 'github_token',
  configured: true,
  state: 'present',
  length: 40,
  protection: 'os-keyring',
  setAt: '2026-12-09T06:30:00.000Z',
  setAtSource: 'orca.storage'
}
const INPUT_ARIA = 'GitHub token（一次性输入，提交后立即清空）'
const HINT =
  '注入是一次性的：无论成功还是被拒，输入框都会当场清空，重试要重新粘贴。' +
  '形状（ghp_/gho_/ghu_/ghs_/ghr_ 或 github_pat_ 前缀，或 40 位十六进制旧 token）由 worker 判定，' +
  '被拒时下面显示的就是 worker 给的原因，输入内容不会出现在看板的任何地方。'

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

/** 弹层里的「字段：值」行读数（标签 + 值两列）；写入时刻按格式归一（本地时区，跨机不同）。 */
function row(testId: string): { label: string; value: string } | null {
  const node = queryByTestId(testId)
  if (node === null) return null
  const raw = node.querySelector('.v')?.textContent ?? ''
  return {
    label: node.querySelector('.k')?.textContent ?? '',
    value: /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(raw.trim()) ? 'YYYY-MM-DD HH:mm' : raw
  }
}

/**
 * 整组读数：弹层外壳 + 四条状态行 + 输入框的每个属性 + 回执区 + 三个按钮。
 * 输入框只记**长度**不记内容（凭据纪律：值不许进任何期望值比对的位点）。
 */
function modalReadings(): Record<string, unknown> {
  const modal = queryByTestId('token-modal')
  const input = queryByTestId('token-input') as HTMLInputElement | null
  return {
    layer: {
      testid: queryByTestId('token-modal-layer') === null ? null : 'token-modal-layer',
      role: queryByTestId('token-modal-layer')?.getAttribute('role') ?? null
    },
    modalRole: modal?.getAttribute('role') ?? null,
    modalAria: modal?.getAttribute('aria-label') ?? null,
    head: modal?.querySelector('.modal-head')?.textContent ?? null,
    sections: Array.from(modal?.querySelectorAll('.section-label') ?? []).map(
      (node) => node.textContent ?? ''
    ),
    statusState: row('token-status-state'),
    statusLength: row('token-status-length'),
    statusSetAt: row('token-status-setat'),
    statusProtection: row('token-status-protection'),
    statusNote: text('token-status-note'),
    unavailable: text('token-unavailable'),
    unavailableRole: queryByTestId('token-unavailable')?.getAttribute('role') ?? null,
    input:
      input === null
        ? null
        : {
            type: input.getAttribute('type'),
            autocomplete: input.getAttribute('autocomplete'),
            autocapitalize: input.getAttribute('autocapitalize'),
            spellcheck: input.getAttribute('spellcheck'),
            aria: input.getAttribute('aria-label'),
            draftLength: input.value.length
          },
    hint: text('token-hint'),
    result: text('token-result'),
    resultKey: text('token-result-key'),
    error: text('token-error'),
    errorRole: queryByTestId('token-error')?.getAttribute('role') ?? null,
    clearButton: {
      text: text('token-clear'),
      disabled: queryByTestId('token-clear')?.hasAttribute('disabled') ?? null
    },
    clearResult: text('token-clear-result'),
    clearResultKey: text('token-clear-result-key'),
    clearError: text('token-clear-error'),
    foot: ['token-refresh', 'token-close', 'token-submit'].map((id) => ({
      id,
      text: text(id),
      disabled: queryByTestId(id)?.hasAttribute('disabled') ?? null
    }))
  }
}

type TokenHandlers = {
  status?: (input: unknown) => unknown
  set?: (input: unknown) => unknown
  clear?: (input: unknown) => unknown
}

/** 挂一块空板（token 状态面必须 mount **前**注册：fetchTokenStatus 在 mount 里同步就发）。 */
async function mountWithToken(handlers: TokenHandlers = {}): Promise<void> {
  container = document.createElement('div')
  document.body.appendChild(container)
  fake = makeFakeFrameOrca()
  for (const name of Object.values(REQUESTS)) {
    fake.plugin.__setHandler(name, (input) => {
      if (name === REQUESTS.snapshot) return { revision: 7, tasks: [], projects: [] }
      if (name === REQUESTS.githubTokenStatus)
        return handlers.status ? handlers.status(input) : STATUS_PAYLOAD
      if (name === REQUESTS.setGithubToken) return handlers.set ? handlers.set(input) : { ok: true }
      if (name === REQUESTS.clearGithubToken)
        return handlers.clear ? handlers.clear(input) : { ok: true }
      return { ok: true }
    })
  }
  disposeBoard = mountBoard(container, fake as unknown as OrcaFrameApi)
  await waitUntil(shown('token-chip'), '工具栏 token chip 没出来')
}

/** 打开弹层并等状态面落定（开弹层会再发一次状态请求并在返回后整体重绘）。 */
async function openTokenDialog(): Promise<void> {
  byTestId('token-chip').click()
  await waitUntil(shown('token-modal'), '弹层没打开')
  await new Promise((done) => setTimeout(done, 20))
}

function typeText(node: HTMLElement, value: string): void {
  const input = node as HTMLInputElement
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function unmount(): void {
  disposeBoard?.()
  disposeBoard = null
  document.body.innerHTML = ''
}

afterEach(unmount)

describe('F-726 token 弹层 DOM 平价（从 mountBoard 真入口）', () => {
  it('未读取档：状态面还没回来时念「尚未读取」，回执区整块缺席、提交可点', async () => {
    await mountWithToken({ status: () => new Promise(() => {}) })
    await openTokenDialog()
    expect(modalReadings()).toEqual({
      layer: { testid: 'token-modal-layer', role: 'presentation' },
      modalRole: 'dialog',
      modalAria: 'GitHub token 注入与清除',
      head: 'GitHub token（一次性注入）',
      sections: ['当前状态', '注入', '清除'],
      statusState: { label: '状态', value: '尚未读取' },
      statusLength: { label: '长度', value: '—' },
      statusSetAt: { label: '写入时间', value: '—' },
      statusProtection: { label: '宿主加密存储', value: '未知' },
      statusNote: null,
      unavailable: null,
      unavailableRole: null,
      input: {
        type: 'password',
        autocomplete: 'new-password',
        autocapitalize: 'none',
        spellcheck: 'false',
        aria: INPUT_ARIA,
        draftLength: 0
      },
      hint: HINT,
      result: null,
      resultKey: null,
      error: null,
      errorRole: null,
      clearButton: { text: '清除本机 token', disabled: false },
      clearResult: null,
      clearResultKey: null,
      clearError: null,
      foot: [
        { id: 'token-refresh', text: '重新读取', disabled: false },
        { id: 'token-close', text: '关闭', disabled: false },
        { id: 'token-submit', text: '注入', disabled: false }
      ]
    })
  })

  it('已有 token 档：三态读数只念长度/时刻/键名，正文与明文一个都不上屏', async () => {
    await mountWithToken()
    await openTokenDialog()
    const readings = modalReadings()
    expect(readings.statusState).toEqual({ label: '状态', value: '已配置' })
    expect(readings.statusLength).toEqual({ label: '长度', value: '40' })
    expect(readings.statusSetAt).toEqual({ label: '写入时间', value: 'YYYY-MM-DD HH:mm' })
    expect(readings.statusProtection).toEqual({ label: '宿主加密存储', value: 'os-keyring' })
    expect(readings.statusNote).toBe(null)
    expect(readings.unavailable).toBe(null)
    expect(readings.result).toBe(null)
    expect(readings.error).toBe(null)
    expect((readings.input as { draftLength: number }).draftLength).toBe(0)
    expect(container.innerHTML.includes('40')).toBe(true)
  })

  it('错误回执档：worker 的拒绝原因原样落 token-error，输入框与闭包同时清空', async () => {
    await mountWithToken({
      set: () => {
        throw new Error('token 形状不对：要 ghp_ 前缀')
      }
    })
    await openTokenDialog()
    typeText(byTestId('token-input'), FAKE_TOKEN)
    byTestId('token-submit').click()
    await waitUntil(shown('token-error'), '错误回执没出来')
    const readings = modalReadings()
    expect(readings.error).toBe('token 形状不对：要 ghp_ 前缀')
    expect(readings.errorRole).toBe('alert')
    expect(readings.result).toBe(null)
    expect(readings.clearResult).toBe(null)
    expect((readings.input as { draftLength: number }).draftLength).toBe(0)
    // 凭据纪律：被拒之后整块面板里都找不到那条值。
    expect(container.innerHTML.includes(FAKE_TOKEN)).toBe(false)
    expect(document.body.textContent?.includes(FAKE_TOKEN)).toBe(false)
  })

  it('接缝回归：输入中的草稿扛得住一次重绘，关掉弹层就没了（权威副本在闭包里）', async () => {
    await mountWithToken()
    await openTokenDialog()
    typeText(byTestId('token-input'), FAKE_TOKEN)
    expect((byTestId('token-input') as HTMLInputElement).value).toBe(FAKE_TOKEN)
    // 「重新读取」→ fetchTokenStatus → 整体重绘：重绘后的输入框是新节点，值只能来自快照。
    byTestId('token-refresh').click()
    await waitUntil(
      () => (queryByTestId('token-input') as HTMLInputElement | null)?.value === FAKE_TOKEN,
      '重绘把草稿弄丢了'
    )
    expect((queryByTestId('token-input') as HTMLInputElement).getAttribute('type')).toBe('password')
    // dispose 擦草稿：重挂一块板，输入框必须回到空。
    unmount()
    await mountWithToken()
    await openTokenDialog()
    expect((byTestId('token-input') as HTMLInputElement).value).toBe('')
  })
})

describe('F-726 §2.3.1 token 弹层逐字搬运证明', () => {
  const ROW_ANCHOR = 'const buildTokenRow = ('
  const ROW_CLOSER = ': HTMLElement => {'
  const MODAL_ANCHOR = 'const buildTokenModal = ('
  const MODAL_CLOSER = '): HTMLElement => {'

  /**
   * 搬前基线：立项 tip d12a4bc3 的 board.tsx 里 buildTokenRow 7 行、buildTokenModal 175 行。
   * 闭包体提到模块顶层之后 oxfmt 会按新的可用宽度重排折行，所以「逐字」拆成两条互补的哈希——
   * 排版是搬家唯一合法的差异：
   * - LOGIC：掐掉全部空白的正文（缩进 / 折行 / 空行都不进哈希，逻辑动一个字就红）；
   * - COPY：正文里的字符串与模板字面量原样逐行拼接（文案里多一个空格也红）。
   */
  const ROW_LOGIC = 172
  const ROW_LOGIC_SHA = '5fbe43ff16935502d58144884b829017e722f91c2b52e21cc565d361a40f8f05'
  const ROW_COPY_SHA = '293e7629d72d965b4e296d6b47672d7320e0508bc740c45dce834eb73764a8c3'
  const MODAL_LOGIC = 5367
  const MODAL_LOGIC_SHA = 'c1e2b88f75faa275ae4763cccfb2adc6a360b702f6cf42269825c02f2a1aed0d'
  const MODAL_COPY_SHA = '1d5d49a1aa0cd43a9ba7a699263607b42e0e83794002b2af36f39595abfe42a1'
  /**
   * 唯一的接缝差异：草稿的权威副本留在 board.tsx 的 mount 闭包里（E1 凭据纪律 + dispose 擦草稿），
   * 所以新模块里那一行写成 `setTokenDraft(input.value)`。算哈希前先把它换回搬前的字面量，
   * 于是两条哈希仍然只回答一个问题：除了这一处，正文有没有被改过。
   */
  const SEAM = 'setTokenDraft(input.value)'
  const ORIGINAL = 'tokenDraft = input.value'

  it('buildTokenRow 整段逐字相等，一个字节都不许多也不许少', () => {
    const body = functionBody(moduleSource('board-token-modal.ts'), ROW_ANCHOR, ROW_CLOSER)
    const logic = stripSpace(body)
    expect(logic).toHaveLength(ROW_LOGIC)
    expect(sha256(logic)).toBe(ROW_LOGIC_SHA)
    expect(sha256(stringLiterals(body))).toBe(ROW_COPY_SHA)
  })

  it('buildTokenModal 除「草稿写回闭包」这一行外逐字相等，且那一行恰好出现一次', () => {
    const raw = functionBody(moduleSource('board-token-modal.ts'), MODAL_ANCHOR, MODAL_CLOSER)
    expect(occurrences(raw, SEAM)).toBe(1)
    // 新模块从不自己持有草稿：正文里除了走 deps 的那一次写回，不许出现任何 tokenDraft 赋值。
    expect(occurrences(raw, 'tokenDraft =')).toBe(0)
    const body = raw.replace(SEAM, ORIGINAL)
    const logic = stripSpace(body)
    expect(logic).toHaveLength(MODAL_LOGIC)
    expect(sha256(logic)).toBe(MODAL_LOGIC_SHA)
    expect(sha256(stringLiterals(body))).toBe(MODAL_COPY_SHA)
  })

  it('board.tsx 只剩调用点：token 变量、fetchTokenStatus 与 dispose 擦草稿都在原处', () => {
    const source = moduleSource('board.tsx')
    expect(source.includes(ROW_ANCHOR)).toBe(false)
    expect(source.includes(MODAL_ANCHOR)).toBe(false)
    expect(source).toMatch(/import \{[^}]*buildTokenModal[^}]*\} from '\.\/board-token-modal'/)
    expect(source).toContain('let tokenStatus: ReturnType<typeof tokenView> | null = null')
    expect(source).toContain('const fetchTokenStatus = async (): Promise<void> => {')
    expect(source).toContain('void fetchTokenStatus()')
    expect(source).toContain("    tokenDraft = ''\n    tokenModalOpen = false")
    expect(source.match(/buildTokenModal\(/g) ?? []).toHaveLength(1)
  })
})

function moduleSource(rel: string): string {
  return readFileSync(resolve(import.meta.dirname, rel), 'utf8').replace(/\r\n/g, '\n')
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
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

/** 掐掉全部空白：搬家只许改排版，于是排版不进哈希。 */
function stripSpace(body: string): string {
  return body.replace(/\s+/g, '')
}

/** 正文里的字符串与模板字面量，原样逐行拼接——文案的空白与内容一起进哈希。 */
function stringLiterals(body: string): string {
  return (body.match(/'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g) ?? []).join('\n')
}
