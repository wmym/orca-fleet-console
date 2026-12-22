// @vitest-environment happy-dom
/**
 * F-724 第 2 轮：树形画布顶部「宿主活跃会话」带的呈现口径。
 *
 * 钉的是四条会静默出错的判据（PRD §2.4 + §7），不是长相：
 * - 三态：hostSessions 缺省 = 没读到 → 既不出带也不加脚注段；`items: []` = 确实没有 → 不出带但脚注「未纳管 0」；
 * - 分组标签：`fleet-agent/` 前缀的是舰队自己派发、只是没留 sessionId 锚点，不许念成「未纳管」；
 * - 不吞行：两条分组都要出得来，条数与 items 对得上；
 * - 陈旧只标记不过滤：宿主 running 会挂着 6 天前的会话，那行必须还在、且带可见标记。
 * 另外钉两条边界：完整 sessionId 只在 title 里、面板不发任何请求。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EVENTS, REQUESTS } from '../shared/fleet-protocol.mjs'
import { mountBoard } from './board'
import {
  HOST_SESSION_GROUP_LABELS,
  hostSessionGroupsOf,
  hostSessionTimeView,
  hostSessionsFootNote,
  readHostSessions
} from './board-host-sessions'
import { makeFakeFrameOrca, type FakeFrameOrca } from '../testing/orca-stub'
import { STATUS_COLORS } from './board-tree-dom-types'
import type { OrcaFrameApi } from 'orca/frame'

const DAY_MS = 24 * 60 * 60 * 1000
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString()

function task(overrides: Record<string, unknown> = {}): FleetTaskView {
  return {
    id: 'T-1',
    title: '看会话',
    status: 'running',
    lane: 'running',
    projectId: 'p-orca',
    agentKind: 'qoder',
    base: 'main',
    branch: 'fleet-agent/agent-T-1',
    worktreeName: 'agent-T-1',
    startedAt: '2026-12-07T10:00:00.000Z',
    updatedAt: '2026-12-07T10:12:00.000Z',
    elapsedMs: 732000,
    timeoutSec: 1800,
    usage: { turns: 4, tokens: 1000 },
    needsYou: null,
    review: null,
    lastEvent: null,
    unseen: false,
    ...overrides
  } as unknown as FleetTaskView
}

const SESSIONS = [
  {
    sessionId: 'sess-loose',
    agent: 'qoder',
    title: '散会话：左边有、树里没有',
    branch: 'main',
    updatedAt: ago(5 * 60 * 1000)
  },
  {
    sessionId: 'bf9c948d-1111-2222-3333-444455556666',
    agent: 'qoder',
    title: null,
    branch: 'fleet-agent/agent-T-2-2',
    updatedAt: ago(6 * DAY_MS)
  }
]

let container: HTMLElement
let fake: FakeFrameOrca
let disposeBoard: (() => void) | null
let actionCalls: unknown[]

function setup(hostSessions?: unknown): void {
  container = document.createElement('div')
  document.body.appendChild(container)
  fake = makeFakeFrameOrca()
  actionCalls = []
  const handler = (name: string, input: unknown): unknown => {
    switch (name) {
      case REQUESTS.snapshot:
        return {
          revision: 7,
          tasks: [task()],
          projects: [{ id: 'p-orca', name: 'orca', active: 1, limit: 3 }],
          ...(hostSessions === undefined ? {} : { hostSessions })
        }
      case REQUESTS.why:
        return { taskId: 'T-1', chain: [] }
      case REQUESTS.diff:
        return { pages: 1, page: 1, lines: 0, patch: '' }
      case REQUESTS.command:
        return { ok: true, command: 'fleet.cleanup', message: '', path: null }
      case REQUESTS.githubTokenStatus:
        return { ok: true, key: 'github_token', configured: true, state: 'present', length: 40 }
      case REQUESTS.action:
        actionCalls.push(input)
        return { ok: true }
      default:
        return { ok: true }
    }
  }
  for (const name of Object.values(REQUESTS)) {
    fake.plugin.__setHandler(name, (input) => handler(name, input))
  }
  disposeBoard = mountBoard(container, fake as unknown as OrcaFrameApi)
}

async function waitUntil(
  condition: () => boolean,
  message = 'condition not met in time'
): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    let ok = false
    try {
      ok = condition()
    } catch {
      ok = false
    }
    if (ok) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(message)
}

const queryByTestId = (id: string): HTMLElement | null =>
  container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
const byTestId = (id: string): HTMLElement => {
  const node = queryByTestId(id)
  if (node === null) throw new Error(`missing [data-testid="${id}"]`)
  return node
}

/** 挂板并切到树视图（带只长在树形画布里，泳道视图不动）。 */
async function mountTree(hostSessions?: unknown): Promise<void> {
  setup(hostSessions)
  await waitUntil(() => queryByTestId('view-tree') !== null, '视图切换钮没出来')
  container.querySelector('[data-testid="view-tree"]')!.click()
  await waitUntil(() => queryByTestId('tree-canvas') !== null, '树画布没出来')
}

afterEach(() => {
  disposeBoard?.()
  disposeBoard = null
  document.body.innerHTML = ''
  vi.useRealTimers()
})

describe('F-724 hostSessions 的三态呈现', () => {
  it('字段整体缺省 = 没读到：不出带，脚注也不加「未纳管」那一段', async () => {
    await mountTree()
    expect(queryByTestId('host-sessions')).toBe(null)
    const foot = byTestId('tree-summary').textContent ?? ''
    expect(foot).toContain('命中 1 / 共 1 条')
    expect(foot).not.toContain('未纳管')
    expect(foot).toContain('滚轮缩放')
  })

  it('items: [] = 确实没有：不出带，但脚注念「未纳管 0」', async () => {
    await mountTree({ items: [], truncated: false })
    expect(queryByTestId('host-sessions')).toBe(null)
    expect(byTestId('tree-summary').textContent).toContain('未纳管 0 个会话')
  })

  it('读到条目：带出来，脚注按分组念，不把已派发的算进「未纳管」', async () => {
    await mountTree({ items: SESSIONS, truncated: false })
    expect(queryByTestId('host-sessions')).not.toBe(null)
    const foot = byTestId('tree-summary').textContent ?? ''
    expect(foot).toContain('未纳管 1 个会话')
    expect(foot).toContain('舰队已派发无锚点 1 个')
    expect(byTestId('host-sessions-count').textContent).toBe('2')
    expect(byTestId('host-sessions').querySelectorAll('.tree-hs-row')).toHaveLength(2)
  })

  it('带挂在画布外面（wrap 第一格），不叠在舞台上盖住根节点', async () => {
    await mountTree({ items: SESSIONS, truncated: false })
    const stage = byTestId('tree-canvas')
    const band = byTestId('host-sessions')
    const mount = band.parentElement
    expect(stage.contains(band)).toBe(false)
    expect(mount?.parentElement).toBe(stage.parentElement)
    expect(stage.parentElement?.firstElementChild).toBe(mount)
  })

  it('truncated 才念「已截断」，没截断就不冒这句话', async () => {
    await mountTree({ items: SESSIONS, truncated: true })
    expect(byTestId('host-sessions-truncated').textContent).toContain('已截断')
    await mountTree({ items: SESSIONS, truncated: false })
    expect(queryByTestId('host-sessions-truncated')).toBe(null)
  })
})

describe('F-724 §7 两条修正：分组标签与陈旧标记', () => {
  it('fleet-agent/ 前缀归「舰队已派发（无会话锚点）」，另一条才念「未纳管」，两条都不吞', async () => {
    await mountTree({ items: SESSIONS, truncated: false })
    const band = byTestId('host-sessions')
    expect(byTestId('host-sessions-group-unmanaged').textContent).toBe(
      `${HOST_SESSION_GROUP_LABELS.unmanaged} 1`
    )
    expect(byTestId('host-sessions-group-dispatched').textContent).toBe(
      `${HOST_SESSION_GROUP_LABELS.dispatched} 1`
    )
    const loose = byTestId('host-sessions-row-sess-loose')
    const dispatched = byTestId('host-sessions-row-bf9c948d-1111-2222-3333-444455556666')
    expect(loose.parentElement?.className).toContain('tree-hs-group-unmanaged')
    expect(dispatched.parentElement?.className).toContain('tree-hs-group-dispatched')
    // 派发那条不许出现在「未纳管」分组里（标签误伤就是这条用例红的时候）。
    expect(band.textContent).not.toMatch(/未纳管会话 0/)
    // 宿主没给标题 → 占位文案，不留空白行。
    expect(dispatched.textContent).toContain('（无标题会话）')
  })

  it('陈旧行带可见标记且仍在带上（只标记，不过滤）', async () => {
    await mountTree({ items: SESSIONS, truncated: false })
    const stale = byTestId('host-sessions-stale-bf9c948d-1111-2222-3333-444455556666')
    expect(stale.textContent).toBe('陈旧')
    expect(stale.closest('.tree-hs-row')).toBe(
      byTestId('host-sessions-row-bf9c948d-1111-2222-3333-444455556666')
    )
    // 新鲜那条不许被误标。
    expect(byTestId('host-sessions-row-sess-loose').querySelector('.tree-hs-stale')).toBe(null)
    // 陈旧行仍显示 updatedAt（相对时长与本地时刻都在文本里）。
    expect(
      byTestId('host-sessions-row-bf9c948d-1111-2222-3333-444455556666').textContent
    ).toContain('6 天前')
  })

  it('快照推送只重绘带：换成 items: [] 后带消失、脚注改口', async () => {
    await mountTree({ items: SESSIONS, truncated: false })
    fake.plugin.__emit(EVENTS.state, {
      revision: 8,
      tasks: [task()],
      projects: [{ id: 'p-orca', name: 'orca', active: 1, limit: 3 }],
      hostSessions: { items: [], truncated: false }
    })
    await waitUntil(
      () => byTestId('tree-summary').textContent?.includes('未纳管 0 个会话') ?? false
    )
    expect(queryByTestId('host-sessions')).toBe(null)
  })
})

describe('F-724 保密与只读边界', () => {
  it('完整 sessionId 只在 title 属性里，屏上文本与脚注都不露全 id；面板不发任何请求', async () => {
    await mountTree({ items: SESSIONS, truncated: false })
    const dispatched = byTestId('host-sessions-row-bf9c948d-1111-2222-3333-444455556666')
    expect(dispatched.querySelector('.tree-hs-title')?.getAttribute('title')).toContain(
      'bf9c948d-1111-2222-3333-444455556666'
    )
    expect(dispatched.textContent).not.toContain('bf9c948d-1111-2222-3333-444455556666')
    expect(byTestId('tree-summary').textContent).not.toContain('bf9c948d')

    dispatched.click()
    byTestId('host-sessions-head').click()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(actionCalls).toHaveLength(0)
  })
})

describe('F-724 纯函数口径', () => {
  it('readHostSessions 分得清「没读到」与「确实没有」', () => {
    expect(readHostSessions({})).toBe(null)
    expect(readHostSessions(null)).toBe(null)
    expect(readHostSessions({ hostSessions: { items: 'nope' } })).toBe(null)
    expect(readHostSessions({ hostSessions: { items: [], truncated: false } })).toEqual({
      items: [],
      truncated: false
    })
    expect(hostSessionsFootNote(null)).toBe('')
    expect(hostSessionsFootNote({ items: [], truncated: false })).toBe(' · 未纳管 0 个会话')
    // §7：已派发的那几条不许算进「未纳管」，脚注与带上的分组同一口径。
    expect(hostSessionsFootNote({ items: SESSIONS, truncated: false })).toBe(
      ' · 未纳管 1 个会话 · 舰队已派发无锚点 1 个'
    )
    expect(
      hostSessionsFootNote({
        items: SESSIONS.filter((item) => item.sessionId === 'sess-loose'),
        truncated: false
      })
    ).toBe(' · 未纳管 1 个会话')
  })

  it('hostSessionGroupsOf 不吞行：每条只落一组，branch 缺省的按未纳管念', () => {
    const items = [
      { sessionId: 'a', agent: null, title: null, branch: null, updatedAt: null },
      {
        sessionId: 'b',
        agent: null,
        title: null,
        branch: 'fleet-agent/agent-T-9',
        updatedAt: null
      },
      { sessionId: 'c', agent: null, title: null, branch: 'fleet-agentish', updatedAt: null }
    ]
    const groups = hostSessionGroupsOf(items)
    expect(groups.unmanaged.map((i) => i.sessionId)).toEqual(['a', 'c'])
    expect(groups.dispatched.map((i) => i.sessionId)).toEqual(['b'])
    expect(groups.unmanaged.length + groups.dispatched.length).toBe(items.length)
  })

  it('hostSessionTimeView：拿不到时刻说「时间未知」且不标陈旧，超过一天才标', () => {
    const now = Date.parse('2026-12-13T12:00:00.000Z')
    expect(hostSessionTimeView(null, now)).toEqual({ text: '时间未知', age: null, stale: false })
    expect(hostSessionTimeView('not-a-date', now)).toEqual({
      text: '时间未知',
      age: null,
      stale: false
    })
    expect(hostSessionTimeView('2026-12-13T11:00:00.000Z', now).stale).toBe(false)
    const old = hostSessionTimeView('2026-12-07T12:00:00.000Z', now)
    expect(old.stale).toBe(true)
    expect(old.age).toBe('6 天前')
  })
})

describe('F-722 配色守卫（带出现后仍绿）', () => {
  it('会话带的样式没有新增裸 hex：色值只走 --tree-* / --orca-* token', async () => {
    await mountTree({ items: SESSIONS, truncated: false })
    const css = document.getElementById('fleet-tree-dom-styles')!.textContent ?? ''
    expect(css).toContain('.tree-hs')
    const bare = css.replace(/var\(--orca-[a-z-]+,\s*(?:#[0-9a-f]{3,8}|rgb\([^)]*\))\)/g, 'TOKEN')
    const raw = [...bare.matchAll(/#[0-9a-f]{3,8}\b/g)].map((m) => m[0])
    const semantic = new Set(Object.values(STATUS_COLORS))
    raw.forEach((color) => {
      expect(semantic.has(color) || semantic.has(color.slice(0, 7)), color).toBe(true)
    })
    // 带上的行也不许写内联色（面板侧不新增第二套配色口径）。
    byTestId('host-sessions')
      .querySelectorAll('*')
      .forEach((node) => {
        expect((node as HTMLElement).getAttribute('style'), node.className).toBe(null)
      })
  })
})
