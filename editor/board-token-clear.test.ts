// @vitest-environment happy-dom
/**
 * G9 §9.1：fleet.clearGithubToken 的清除回执按**证据强度**判口径，不再拿一个 `cleared` 布尔
 * 把「本来就没有」和「删了但回读还在」混成同一种 false。
 *
 * 钉法分两层：一层是逐格真值表（每格都写死期望结论，改判定级联必红），一层是跨 48 组组合的
 * 不变量（幂等必须两头有据、事后回读还在就是没清掉、ok 只许给三种结论）。最后过一遍弹层渲染，
 * 确认新档 `absent_prior_unknown` 念得出来、且不因回执字段变多而回显任何凭据内容。
 */
import { describe, expect, it } from 'vitest'
import {
  TOKEN_CLEAR_LABELS,
  tokenClearReceipt
} from './board-projection.mjs'
import { buildTokenModal, type TokenModalSnapshot } from './board-token-modal'

/** 只用来断言「它没出现在不该出现的地方」，从不拿它比对内容。 */
const FAKE_TOKEN = `ghp_${'leakcanary'.repeat(4)}`

const TRUTHY = [true, false, null, undefined] as const

type Receipt = ReturnType<typeof tokenClearReceipt>

/** 逐格真值表：payload → 期望结论。 */
const TABLE: Array<[string, Record<string, unknown>, Receipt['outcome']]> = [
  ['自报清掉 + 事后确证没了', { cleared: true, confirmedAbsent: true }, 'cleared'],
  ['老契约只给 cleared:true（没有解剖字段）', { cleared: true }, 'cleared'],
  [
    '自报清掉但事后回读还在 = 硬证据优先',
    { cleared: true, presentBefore: true, confirmedAbsent: false },
    'unconfirmed'
  ],
  ['自报清掉 + 事前没有 + 事后还在', { cleared: true, presentBefore: false, confirmedAbsent: false }, 'unconfirmed'],
  ['事前确证在 + 事后确证没了 = 真删掉了', { cleared: false, presentBefore: true, confirmedAbsent: true }, 'cleared'],
  ['事前确证在 + 事后确证还在 = 没清掉', { cleared: false, presentBefore: true, confirmedAbsent: false }, 'unconfirmed'],
  ['事前确证在 + 事后没读到 = 不能算幂等', { cleared: false, presentBefore: true }, 'unconfirmed'],
  ['事前确证在 + 事后显式 null = 不能算幂等', { cleared: false, presentBefore: true, confirmedAbsent: null }, 'unconfirmed'],
  ['两头都确证没有 = 幂等', { cleared: false, presentBefore: false, confirmedAbsent: true }, 'noop'],
  ['自报清掉优先于幂等结论', { cleared: true, presentBefore: false, confirmedAbsent: true }, 'cleared'],
  ['无 cleared 字段但两头确证没有', { presentBefore: false, confirmedAbsent: true }, 'noop'],
  ['只确证事后没了（事前未知）= 已确认不存在', { confirmedAbsent: true }, 'absent_prior_unknown'],
  ['老 worker 只给 cleared:false + 事后确证没了', { cleared: false, confirmedAbsent: true }, 'absent_prior_unknown'],
  ['事前 null（读了但读失败）不算「确证没有」', { presentBefore: null, confirmedAbsent: true }, 'absent_prior_unknown'],
  ['事前没有 + 事后没确证 = 未确认', { presentBefore: false, confirmedAbsent: false }, 'unconfirmed'],
  ['事前没有 + 事后没给 = 未知（但保留事前证据）', { presentBefore: false }, 'unknown'],
  ['两头都读失败 = 未知', { presentBefore: null, confirmedAbsent: null }, 'unknown'],
  ['一个证据都没给 = 未知', {}, 'unknown'],
  ['老契约只有 cleared:false = 未知，不再虚报幂等', { cleared: false }, 'unknown'],
  ['入参不是对象 = 未知', null, 'unknown']
] as unknown as Array<[string, Record<string, unknown>, Receipt['outcome']]>

describe('§9.1 tokenClearReceipt 按证据强度分档', () => {
  it.each(TABLE)('%s → 该档结论', (_name, payload, outcome) => {
    expect(tokenClearReceipt(payload).outcome).toBe(outcome)
  })

  it('五档标签齐备且各不相同（展示面不能有两档念成一句话）', () => {
    const labels = Object.values(TOKEN_CLEAR_LABELS)
    expect(labels).toHaveLength(5)
    expect(new Set(labels).size).toBe(5)
    expect(TOKEN_CLEAR_LABELS.absent_prior_unknown).toBe('已确认不存在')
    expect(TOKEN_CLEAR_LABELS.noop).toBe('无需清除')
  })
})

describe('§9.1 判定级联的不变量（48 组组合全过）', () => {
  const all = TRUTHY.flatMap((presentBefore) =>
    TRUTHY.flatMap((confirmedAbsent) =>
      [true, false, undefined].map((cleared) => ({ presentBefore, confirmedAbsent, cleared }))
    )
  )

  it('事后回读确证还在 = 无论 worker 自报什么都算「没清掉」', () => {
    for (const payload of all.filter((p) => p.confirmedAbsent === false)) {
      const view = tokenClearReceipt({ ok: true, key: 'github_token', ...payload })
      expect(view.outcome, JSON.stringify(payload)).toBe('unconfirmed')
      expect(view.ok).toBe(false)
    }
  })

  it('说「本来就没有」（noop）必须两头都握有证据', () => {
    for (const payload of all) {
      const view = tokenClearReceipt({ ok: true, key: 'github_token', ...payload })
      if (view.outcome !== 'noop') continue
      expect(payload.presentBefore, JSON.stringify(payload)).toBe(false)
      expect(payload.confirmedAbsent, JSON.stringify(payload)).toBe(true)
      expect(view.detailText).toContain('本机本来就没有这条键')
    }
  })

  it('absent_prior_unknown 只说当前干净，不冒充幂等', () => {
    const hits = all.filter(
      (p) => tokenClearReceipt({ ok: true, key: 'github_token', ...p }).outcome === 'absent_prior_unknown'
    )
    expect(hits.length).toBeGreaterThan(0)
    for (const payload of hits) {
      expect(payload.confirmedAbsent, JSON.stringify(payload)).toBe(true)
      expect(payload.presentBefore === true, JSON.stringify(payload)).toBe(false)
      expect(payload.presentBefore === false, JSON.stringify(payload)).toBe(false)
      expect(payload.cleared, JSON.stringify(payload)).not.toBe(true)
      const view = tokenClearReceipt({ ok: true, key: 'github_token', ...payload })
      expect(view.label).toBe('已确认不存在')
      expect(view.detailText).toContain('无法确认清除前是否存在')
      expect(view.detailText).toContain('可能删掉了已有键')
      expect(view.detailText).not.toContain('幂等成功')
    }
  })

  it('ok 只许给 cleared / noop / absent_prior_unknown，且标签恒等于 TOKEN_CLEAR_LABELS 的同档', () => {
    for (const payload of all) {
      const view = tokenClearReceipt({ ok: true, key: 'github_token', ...payload })
      expect(Object.keys(TOKEN_CLEAR_LABELS)).toContain(view.outcome)
      expect(view.label).toBe(TOKEN_CLEAR_LABELS[view.outcome as keyof typeof TOKEN_CLEAR_LABELS])
      expect(view.ok).toBe(
        view.outcome === 'cleared' ||
          view.outcome === 'noop' ||
          view.outcome === 'absent_prior_unknown'
      )
      expect(view.detailText).not.toBe('')
    }
  })

  it('事前确证「没有」这条证据不因事后没读到而被抹掉', () => {
    const view = tokenClearReceipt({ ok: true, key: 'github_token', presentBefore: false })
    expect(view.outcome).toBe('unknown')
    expect(view.ok).toBe(false)
    expect(view.detailText).toContain('清除前确认没有这条键')
  })

  it('写入时刻没清掉时逐档都要念出来（状态面会读成未配置 + 旧时刻）', () => {
    for (const payload of [
      { cleared: true },
      { presentBefore: false, confirmedAbsent: true },
      { confirmedAbsent: true },
      { presentBefore: true, confirmedAbsent: false },
      {}
    ]) {
      const view = tokenClearReceipt({ ok: true, key: 'github_token', ...payload, hadSetAt: true })
      expect(view.detailText, JSON.stringify(payload)).toContain('但写入时刻没清掉')
    }
    const clean = tokenClearReceipt({
      ok: true,
      key: 'github_token',
      cleared: true,
      hadSetAt: true,
      setAtCleared: true
    })
    expect(clean.detailText).not.toContain('但写入时刻没清掉')
  })
})

describe('§9.1 弹层展示新档且永不回显凭据内容', () => {
  const deps = {
    closeTokenModal: () => {},
    submitGithubToken: async () => {},
    clearGithubToken: async () => {},
    fetchTokenStatus: async () => {},
    setTokenDraft: () => {}
  }
  const base: TokenModalSnapshot = {
    tokenStatus: null,
    tokenStatusNote: null,
    tokenDraft: '',
    tokenSubmitting: false,
    tokenReceipt: null,
    tokenError: null,
    tokenClearing: false,
    tokenClearResult: null,
    tokenClearError: null
  }
  const render = (payload: Record<string, unknown>) => {
    const layer = buildTokenModal(
      { ...base, tokenClearResult: tokenClearReceipt(payload) },
      deps
    )
    return { layer, receipt: layer.querySelector('[data-testid="token-clear-result"]')! }
  }

  it('absent_prior_unknown 念成「已确认不存在」并按 ok 走 status 语义', () => {
    const { receipt } = render({ ok: true, key: 'github_token', confirmedAbsent: true })
    expect(receipt.getAttribute('role')).toBe('status')
    expect(receipt.querySelector('.k')!.textContent).toBe('已确认不存在')
    expect(receipt.querySelector('.v')!.textContent).toContain('无法确认清除前是否存在')
    expect(receipt.textContent).toContain('加密存储 未知')
  })

  it('unconfirmed 是告警而不是成功提示', () => {
    const { receipt } = render({
      ok: true,
      key: 'github_token',
      cleared: true,
      presentBefore: true,
      confirmedAbsent: false
    })
    expect(receipt.getAttribute('role')).toBe('alert')
    expect(receipt.querySelector('.k')!.textContent).toBe('未确认清除')
  })

  it('回执多带内容字段也只取无那一份：凭据原文不出现在弹层任何地方', () => {
    const { layer, receipt } = render({
      ok: true,
      key: 'github_token',
      confirmedAbsent: true,
      token: FAKE_TOKEN,
      value: FAKE_TOKEN,
      previous: FAKE_TOKEN,
      detail: { token: FAKE_TOKEN, text: FAKE_TOKEN }
    })
    const view = tokenClearReceipt({ ok: true, key: 'github_token', confirmedAbsent: true })
    expect(view.keyText).toBe('github_token')
    expect(receipt.textContent).not.toContain(FAKE_TOKEN)
    expect(layer.innerHTML).not.toContain(FAKE_TOKEN)
    const input = layer.querySelector<HTMLInputElement>('[data-testid="token-input"]')!
    expect(input.getAttribute('type')).toBe('password')
    expect(input.getAttribute('autocomplete')).toBe('new-password')
    expect(input.value).toBe('')
  })
})
