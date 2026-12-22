/**
 * F-726 §2.3 的钉子：宿主环境脱敏段搬到 editor/board-host-env.ts 之后，
 * board.tsx 交出的还得是**同一批绑定**——外部消费点（board.test.tsx 的 D71/D77 对拍用例）
 * 一个字都不必改，变的只是符号住在哪个文件里。
 *
 * 只钉同一性与「没留副本」，不重抄判据样例：遮蔽行为仍由 board.test.tsx 与 observer.test.mjs
 * 那两条逐字对拍用例兜（本单一条断言都没动它们），这里再加一份只会多一个能同时改错的副本。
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
