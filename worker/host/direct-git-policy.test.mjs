// worker/host/direct-git-policy.mjs 单测：allowLocalDirectGit 的取值口径（只有布尔 false 算关闸）、
// fail-open（未接线 / 读取抛错 / 值缺失都按开）、模块级绑定（bind 一次三个直连模块全局生效），
// 以及设置键与 orca-plugin.json 声明的一致性——键名漂移会让开关变成摆设。

import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'

import {
  DIRECT_GIT_SETTING_KEY,
  bindDirectGitPolicy,
  createDirectGitPolicy,
  defaultDirectGitPolicy,
  directGitNotice,
  directGitRefusal,
  isDirectGitPolicyBound
} from './direct-git-policy.mjs'

afterEach(() => {
  bindDirectGitPolicy(null)
})

describe('createDirectGitPolicy 取值口径', () => {
  it('未注入读取器（未接线）→ 按开（fail-open：今天的行为）', async () => {
    await expect(createDirectGitPolicy().isEnabled()).resolves.toBe(true)
  })

  it('读取器返回 false → 关；返回 true / undefined / null / 非布尔 → 一律开', async () => {
    await expect(createDirectGitPolicy({ readSetting: () => false }).isEnabled()).resolves.toBe(
      false
    )
    for (const value of [true, undefined, null, 'false', 0, {}]) {
      await expect(createDirectGitPolicy({ readSetting: () => value }).isEnabled()).resolves.toBe(
        true
      )
    }
  })

  it('读取器抛错 / reject → 按开（fail-open：设置读失败是宿主问题，不是用户关闸）', async () => {
    await expect(
      createDirectGitPolicy({
        readSetting: () => {
          throw new Error('host 没有 settings.get')
        }
      }).isEnabled()
    ).resolves.toBe(true)
    await expect(
      createDirectGitPolicy({
        readSetting: async () => {
          throw new Error('capability_denied')
        }
      }).isEnabled()
    ).resolves.toBe(true)
  })

  it('读取器收到的是设置键本身，异步值会被 await', async () => {
    let seen = null
    const policy = createDirectGitPolicy({
      readSetting: (key) => {
        seen = key
        return Promise.resolve(false)
      }
    })
    await expect(policy.isEnabled()).resolves.toBe(false)
    expect(seen).toBe(DIRECT_GIT_SETTING_KEY)
  })

  it('readSetting 不是函数也不是 null → TypeError（接线写错要在装配期炸）', () => {
    expect(() => createDirectGitPolicy({ readSetting: 'nope' })).toThrow(TypeError)
    expect(() => createDirectGitPolicy({ readSetting: null })).not.toThrow()
  })
})

describe('拒绝文案', () => {
  it('refusal / notice 都点名设置键与 PRD §4 隔离，且带上被拦的动作', () => {
    const text = directGitRefusal('git diff <base>...HEAD')
    expect(text).toContain(DIRECT_GIT_SETTING_KEY)
    expect(text).toContain('PRD §4')
    expect(text).toContain('git diff <base>...HEAD')
    expect(text).toContain('orca 终端')
    const notice = directGitNotice()
    expect(notice).toContain(DIRECT_GIT_SETTING_KEY)
    expect(notice.length).toBeLessThan(text.length)
  })
})

describe('模块级绑定（三个直连模块的默认策略）', () => {
  it('默认策略未绑定时按开', async () => {
    expect(isDirectGitPolicyBound()).toBe(false)
    await expect(defaultDirectGitPolicy.isEnabled()).resolves.toBe(true)
  })

  it('bind 读取器后默认策略即时生效，解绑后回到 fail-open（不缓存）', async () => {
    let value = false
    bindDirectGitPolicy(() => value)
    expect(isDirectGitPolicyBound()).toBe(true)
    await expect(defaultDirectGitPolicy.isEnabled()).resolves.toBe(false)
    value = true
    await expect(defaultDirectGitPolicy.isEnabled()).resolves.toBe(true)
    bindDirectGitPolicy(null)
    await expect(defaultDirectGitPolicy.isEnabled()).resolves.toBe(true)
  })

  it('bind worker 的 orca 句柄（orca.settings.get）；缺 settings.get 的旧宿主按未接线处理', async () => {
    bindDirectGitPolicy({
      settings: { get: async (key) => (key === DIRECT_GIT_SETTING_KEY ? false : undefined) }
    })
    await expect(defaultDirectGitPolicy.isEnabled()).resolves.toBe(false)
    bindDirectGitPolicy({})
    expect(isDirectGitPolicyBound()).toBe(false)
    await expect(defaultDirectGitPolicy.isEnabled()).resolves.toBe(true)
  })
})

describe('设置键与 orca-plugin.json 声明一致', () => {
  const manifest = JSON.parse(
    readFileSync(new URL('../../orca-plugin.json', import.meta.url), 'utf8')
  )

  it('manifest 声明了同名 boolean 设置，default 为 true（关掉才关闸）', () => {
    const declared = manifest.contributes.settings.find(
      (entry) => entry.key === DIRECT_GIT_SETTING_KEY
    )
    expect(declared).toBeDefined()
    expect(declared.type).toBe('boolean')
    expect(declared.default).toBe(true)
    expect(declared.description).toContain('PRD §4')
  })

  it('读设置需要 settings:own capability，manifest 必须留着它', () => {
    expect(manifest.capabilities.some((entry) => entry.kind === 'settings:own')).toBe(true)
  })
})
