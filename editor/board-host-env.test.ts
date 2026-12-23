/**
 * F-726 §2.3 的钉子：宿主环境脱敏段搬到 editor/board-host-env.ts 之后，
 * board.tsx 交出的还得是**同一批绑定**——外部消费点（board.test.tsx 的 D71/D77 对拍用例）
 * 一个字都不必改，变的只是符号住在哪个文件里。
 *
 * 只钉同一性与「没留副本」，不重抄判据样例：遮蔽行为仍由 board.test.tsx 与 observer.test.mjs
 * 那两条逐字对拍用例兜（本单一条断言都没动它们），这里再加一份只会多一个能同时改错的副本。
 * 唯一的例外是文件末尾 5020704167 那组：ReDoS 要钉的是「两侧同一个谓词 + 同一个结论 + 有回溯
 * 上界」，逐字相同的表结构证明不了后两条，所以按 finding 补在这儿（本组维护 board-host-env.ts）。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  HOST_ENV_NOISE,
  HOST_ENV_PATH_REDACTION,
  HOST_ENV_PATH_TOKENS,
  isHostEnvNoiseLine,
  maskHostEnvPaths,
  stripHostEnvNoise
} from './board'
import * as hostEnv from './board-host-env'
import {
  HOST_ENV_NOISE as WORKER_HOST_ENV_NOISE,
  isHostEnvNoiseLine as workerIsHostEnvNoiseLine
} from '../worker/observer/observer.mjs'

describe('F-726 board-host-env 抽出后的 re-export 同一性', () => {
  it('board.tsx 交出的六个脱敏符号与 board-host-env 导出的是同一份引用', () => {
    expect(HOST_ENV_NOISE).toBe(hostEnv.HOST_ENV_NOISE)
    expect(HOST_ENV_PATH_TOKENS).toBe(hostEnv.HOST_ENV_PATH_TOKENS)
    expect(HOST_ENV_PATH_REDACTION).toBe(hostEnv.HOST_ENV_PATH_REDACTION)
    expect(isHostEnvNoiseLine).toBe(hostEnv.isHostEnvNoiseLine)
    expect(maskHostEnvPaths).toBe(hostEnv.maskHostEnvPaths)
    expect(stripHostEnvNoise).toBe(hostEnv.stripHostEnvNoise)
  })

  it('board.tsx 只剩 re-export，不再自带判据副本', () => {
    const source = readFileSync(resolve(import.meta.dirname, 'board.tsx'), 'utf8')
    expect(source).toContain("export * from './board-host-env'")
    expect(source.includes('export const HOST_ENV_NOISE')).toBe(false)
    expect(source.includes('function stripHostEnvNoise')).toBe(false)
    expect(source.includes('const MACHINE_TOKEN_RE')).toBe(false)
  })
})

/**
 * 5020704167：POSIX 路径判据两侧同源 + 线性。
 * board.test.tsx 那条对拍钉的是「两张表逐字相同」，钉不住「同一条判据在两侧给出同一个结论」，
 * 也钉不住回溯上界——而这两点正是这条判据的安全边界（答案文本先过判据、后截断，显示层这道闸
 * 直接坐在宿主机可控文本上）。所以这一条按 finding 单独补，不是把 D71/D77 的样本再抄一遍。
 */
describe('5020704167：POSIX 路径判据两侧同源、恶意串线性', () => {
  const posixOf = (table: readonly { name: string; re: RegExp }[]) =>
    table.find((criterion) => criterion.name === 'POSIX 路径独占整行')

  const HITS = [
    '/tmp/fleet-scratch/outbox/',
    '/var/log/app.log',
    '/home/user/.orca/plugins-data/fleet-console/fleet.db',
    '/srv/app',
    '/a/b'
  ]
  const MISSES = ['/tmp', '/a', '/', '//', '/tmp/', 'src/main/foo.ts', '/tmp/x y', 'http://h/a/b']

  it('两侧 POSIX 判据是同一个谓词（source/flags 逐字一致，且不含区间量词）', () => {
    const board = posixOf(HOST_ENV_NOISE)
    const worker = posixOf(WORKER_HOST_ENV_NOISE)
    expect(board, 'board-host-env 里没有 POSIX 路径判据').toBeDefined()
    expect(worker, 'worker observer 里没有 POSIX 路径判据').toBeDefined()
    expect(board?.re.source).toBe(worker?.re.source)
    expect(board?.re.flags).toBe(worker?.re.flags)
    // 区间量词 (?:X+/?){2,} 就是那条指数回溯的根，两侧都不许再写回来。
    expect(board?.re.source, `POSIX 判据又出现区间量词：${board?.re.source}`).not.toContain('{')
  })

  it('同一批样本喂两侧，整行结论一致（真路径命中，普通文本与单段路径不误伤）', () => {
    for (const sample of [...HITS, ...MISSES]) {
      expect(isHostEnvNoiseLine(sample), sample).toBe(workerIsHostEnvNoiseLine(sample))
    }
    for (const sample of HITS) expect(isHostEnvNoiseLine(sample), sample).toBe(true)
    for (const sample of MISSES) expect(isHostEnvNoiseLine(sample), sample).toBe(false)
  })

  it('恶意串两侧都不卡（24–64 字符各 < 50ms）', () => {
    for (const length of [24, 26, 28, 30, 34, 40, 64]) {
      const evil = `/${'a'.repeat(length - 2)}!`
      const started = performance.now()
      expect(isHostEnvNoiseLine(evil), `${length} 字符恶意串被判成泄露`).toBe(false)
      expect(performance.now() - started, `${length} 字符恶意串耗时失控`).toBeLessThan(50)
    }
  })
})
