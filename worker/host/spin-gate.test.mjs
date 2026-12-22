/**
 * F-747 §4：空转判死第二把闸（转录 mtime 新鲜度 = 推迟，不是取消）的用例。
 *
 * 1–3、5、6 测纯函数叶子（不碰 fs、不碰时钟）；第 4 条是**静态锚**，读 orca-runner.mjs 的源码
 * 文本——`silenceByTask` 是闭包私有，新测试文件拿不到运行时的 ticks 账，只能这样钉「两把闸不串账」。
 * 手法参照 F-745 §3.7（静态锚与运行时用例分开）与 F-742 §3（叶子是真的叶子 + 唯一搬出源）。
 *
 * 所有时间窗都从 `EMPTY_SPIN_MTIME_GRACE_MS` **派生**而不是写死秒数：§8.4 允许按实测分布重算那个
 * 数字，判据形状不该跟着一起红。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  BLANK_PROBE,
  EMPTY_SPIN_MTIME_GRACE_MS,
  decideSpinMtimeGrace,
  isJsonEventLine
} from './spin-gate.mjs'

const GRACE = EMPTY_SPIN_MTIME_GRACE_MS

describe('F-747 §2.2：新鲜度闸的判据（只看 mtimeMs，不看 status）', () => {
  // 真机读数（台账 §38.1 + 转录 8be4c6e6… 现读）：判死 17:49:10.464Z、最后一次落笔 17:49:02.247Z。
  const DEATH_MS = Date.parse('2026-12-13T17:49:10.464Z')
  const LAST_WRITE_MS = Date.parse('2026-12-13T17:49:02.247Z')

  it('1. T-193 第 1 轮形状重放：末笔距判死 8.2s、graceMs 取默认 → 推迟、不报', () => {
    const ageMs = DEATH_MS - LAST_WRITE_MS
    expect(ageMs / 1000).toBeCloseTo(8.2, 1) // 夹具本身就是那条真机读数
    const verdict = decideSpinMtimeGrace({
      transcript: { status: 'quiet', mtimeMs: LAST_WRITE_MS, bytes: 266587 },
      nowMs: DEATH_MS
    })
    expect(verdict.defer).toBe(true)
    expect(verdict.reason).toBe('mtime_fresh')
  })

  it('2. 真死形状一步都没放宽：mtimeMs 拿不出证据（null / NaN / 非数 / 缺探针）一律照报', () => {
    // 这几支就是 orca-runner 里 BLANK_PROBE 的真实去向：absent、:1750 与 :1997 的 unverifiable。
    expect(BLANK_PROBE.mtimeMs).toBeNull()
    const shapes = [
      { status: 'absent', ...BLANK_PROBE, reason: 'no_transcript_files' },
      { status: 'unverifiable', ...BLANK_PROBE, reason: 'fs_probe_unsupported' },
      { status: 'unverifiable', ...BLANK_PROBE, reason: 'probe_failed' },
      { status: 'quiet', path: '/x/y.jsonl', bytes: 0, mtimeMs: Number.NaN },
      { status: 'quiet', path: '/x/y.jsonl', bytes: 0, mtimeMs: String(LAST_WRITE_MS) },
      { status: 'quiet', path: '/x/y.jsonl', bytes: 0 }
    ]
    for (const transcript of shapes) {
      const verdict = decideSpinMtimeGrace({ transcript, nowMs: DEATH_MS })
      expect(verdict, `探针没证据却拿到了否决权：${JSON.stringify(transcript)}`).toMatchObject({
        defer: false,
        reason: 'no_mtime_evidence'
      })
    }
  })

  it('3. 不是永不收口：mtimeMs 固定、nowMs 推过 graceMs → 照报；且推迟不等于清零 ticks', () => {
    const fixed = LAST_WRITE_MS
    const fresh = decideSpinMtimeGrace({ transcript: { mtimeMs: fixed }, nowMs: fixed + GRACE - 1 })
    expect(fresh.defer).toBe(true)
    // 恰好到窗口边界即照报（判据是 `< graceMs`，不是 `<=`）。
    const atEdge = decideSpinMtimeGrace({ transcript: { mtimeMs: fixed }, nowMs: fixed + GRACE })
    expect(atEdge).toMatchObject({ defer: false, reason: 'mtime_stale' })
    const longDead = decideSpinMtimeGrace({
      transcript: { mtimeMs: fixed },
      nowMs: fixed + GRACE + 600_000
    })
    expect(longDead).toMatchObject({ defer: false, reason: 'mtime_stale' })
    // `defer` 与 `resetTicks` 必须是两件事：推迟那一支永不清零 ticks，否则死任务永远挂在 running。
    expect(fresh).toHaveProperty('resetTicks', false)
    expect(Object.keys(fresh).sort()).toEqual(['defer', 'reason', 'resetTicks'])
  })

  it('5. graceMs 可注入：graceMs=0 退化成「没有第二把闸」，证明那个数字真承重', () => {
    const sameTranscript = { status: 'quiet', mtimeMs: LAST_WRITE_MS }
    // 同一份转录、同一个时钟：默认窗口推迟，graceMs=0 立刻照报。
    expect(decideSpinMtimeGrace({ transcript: sameTranscript, nowMs: DEATH_MS }).defer).toBe(true)
    expect(
      decideSpinMtimeGrace({ transcript: sameTranscript, nowMs: DEATH_MS, graceMs: 0 })
    ).toMatchObject({ defer: false, reason: 'mtime_stale' })
  })

  it('6. :1800 那一支的形状：status=unverifiable 但 mtimeMs 是新鲜真数 → 推迟（按 mtime 不按 status）', () => {
    // worker 刚重启、没有字节基线但文件在写——同一状态名，两种形状，按状态名分派会误杀这一种。
    const verdict = decideSpinMtimeGrace({
      transcript: {
        status: 'unverifiable',
        path: '/x/y.jsonl',
        bytes: 266587,
        mtimeMs: LAST_WRITE_MS
      },
      nowMs: DEATH_MS,
      reason: 'no_previous_sample'
    })
    expect(verdict.defer).toBe(true)
    expect(verdict.reason).toBe('mtime_fresh')
  })
})

describe('F-747 §4.4：两把闸不串账（静态锚，读 orca-runner.mjs 源码文本）', () => {
  const runnerSource = readFileSync(resolve(import.meta.dirname, 'orca-runner.mjs'), 'utf8')
  const leafSource = readFileSync(resolve(import.meta.dirname, 'spin-gate.mjs'), 'utf8')
  const growingAt = runnerSource.indexOf("if (transcript.status === 'growing') {")
  const thresholdAt = runnerSource.indexOf('if (entry.ticks < EMPTY_SPIN_TICK_THRESHOLD) {')
  const gateAt = runnerSource.indexOf('decideSpinMtimeGrace({ transcript')
  const pushAt = runnerSource.indexOf('spins.push({')

  it('叶子是真的叶子：spin-gate.mjs 零静态依赖', () => {
    expect(leafSource).not.toMatch(/\bfrom\s+['"]/)
    expect(leafSource).not.toMatch(/\brequire\(/)
  })

  it('(a) orca-runner 确实 import 了 spin-gate.mjs，且锚点都在同一个方法里', () => {
    expect(runnerSource.match(/from '\.\/spin-gate\.mjs'/g)).toHaveLength(1)
    for (const [name, at] of [
      ['entry.ticks < EMPTY_SPIN_TICK_THRESHOLD', thresholdAt],
      ["transcript.status === 'growing'", growingAt],
      ['decideSpinMtimeGrace', gateAt],
      ['spins.push', pushAt]
    ]) {
      expect(at, `源码里找不到锚点 ${name}——下面的顺序断言全是假的`).toBeGreaterThan(0)
    }
  })

  it('(b) 调用点落在阈值判定与 F-735 growing 否决**之后**、照报之前', () => {
    expect(gateAt).toBeGreaterThan(thresholdAt)
    expect(gateAt).toBeGreaterThan(growingAt)
    expect(gateAt).toBeLessThan(pushAt)
  })

  it('(c) 推迟路径调 stashTranscriptSample 的第 4 实参是 false（写成 true 就是串账）', () => {
    const deferAt = runnerSource.indexOf('if (grace.defer) {', gateAt)
    expect(deferAt, '找不到推迟分支——调用点被改形状了').toBeGreaterThan(gateAt)
    // 分支体取到它自己的那句 continue 为止：注释里没有这个词，所以切点稳定。
    const deferSite = runnerSource.slice(deferAt, runnerSource.indexOf('continue', deferAt) + 8)
    const calls = deferSite.match(/stashTranscriptSample\([^)]*\)/g) ?? []
    expect(
      calls,
      `推迟路径应当恰好一次「非否决采样」，实测：${calls.join(' / ') || '（一次都没有）'}`
    ).toEqual(['stashTranscriptSample(key, entry, transcript, false)'])
    expect(deferSite).not.toContain('transcript, true)')
    expect(deferSite).not.toContain('ticks: 0') // 顺手清零 = 把推迟写成取消（K3 的形状）
  })

  it('(d) §5 第一条禁令：阈值仍是 6 tick，且两个名字各只有一个定义点', () => {
    expect(runnerSource).toMatch(/^export const EMPTY_SPIN_TICK_THRESHOLD = 6$/m)
    for (const name of ['BLANK_PROBE', 'isJsonEventLine']) {
      expect(runnerSource, `${name} 又被抄了一份进 orca-runner——定义点必须只在叶子`).not.toMatch(
        new RegExp(`^(?:const|function|var) ${name}\\b`, 'm')
      )
      const inLeaf = (
        leafSource.match(new RegExp(`^export (?:const|function) ${name}\\b`, 'gm')) ?? []
      ).length
      expect(inLeaf, `${name} 在叶子里应当恰好一份`).toBe(1)
    }
  })

  it('(e) 搬出去的判据逐字没变：探针噪声行口径与空值约定都还在', () => {
    expect(BLANK_PROBE).toEqual({ path: null, bytes: null, mtimeMs: null })
    expect(isJsonEventLine('{"type":"assistant"}')).toBe(true)
    expect(isJsonEventLine('PS C:\\wt>')).toBe(false)
    expect(isJsonEventLine('{"truncated')).toBe(false) // 折行/截断按噪声行处理
  })
})
