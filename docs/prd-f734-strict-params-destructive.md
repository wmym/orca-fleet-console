# F-734 破坏性 surface 方法必须当场拒绝未知入参（收 recycle 那次我自己踩的洞）

立项人：评审侧（Qoder Desktop 主会话）。日期：2026-12-13。
**行号一律以你签出的 base 现读为准**，本文给的数字是评审侧在 `b87ae21a` 上实测的，可能因签名漂移而对不上——
对不上以现读为准，并在交付报告里点名差异（这条纪律是 F-730/F-731 两轮教我的，我那两次的行号就错过）。

## 1. 起因（真机事故，责任在评审侧）

我给 `fleet.recycle` 传了 **`taskIds: ["T-178","T-179"]`**（复数、数组）。这个入参名**从来不存在**。
`worker/surface/recycle.mjs` 只用 `params.X !== undefined` 的读法逐个取它认识的键，未知键**静默忽略**：

- 实测现读（`b87ae21a`）：`async function recycle(input = {})` 在 `:601`；函数体只校验
  `apply`（`:604` 取 `=== true`）、`taskId`（`:605-610` 非空字符串否则抛）、`limit`（`:611-617` ≥1 整数）、
  `repo`（`:618-620` 字符串）、`allRepos`（`:624` 取 `=== true`）。**没有任何一处看未知键。**
- 后果：我的 apply 调用等价于「省略 taskId 的**全量扫描**」。返回的 `totals.candidates` 从 2 涨到 3，
  多出来的那条是 **T-180**——刚批准、名义仍在飞的派发。它的分支 ref 被删、工作树登记被 prune。
  这次没丢内容纯属运气：T-180 在回收前 9 秒（11:47:56）已因 `empty_spin` 判死、零提交、分支停在 base。
- 也就是说：**一个拼错的参数名，把「只清两条已合并分支」变成了「扫全仓删分支」**，而返回体一路 `ok:true`。

台账 §28 已把这次事故记在评审侧名下。本单修的是**这类事故的放大器**：静默忽略未知入参。

## 2. 边界（只加闸，不改语义）

1. **不许改「省略 `taskId` = 全量扫描」这个默认**。它是既有契约（`:609` 的报错文案自己就在教调用方这件事），
   改默认会连带把回收路径的既有用例全红，而本单是加校验不是重设计。
2. 本单只管 `recycle` 这一个方法。如果你在现读时发现别的 surface 方法也是同一形状（未知键静默忽略 +
   会删东西），**只点名、不顺手改**，写进报告的「建议后续」里，我来立项。
3. 已知键传 `null` 的合法性不许变（`:612` 显式允许 `limit: null`、`:618` 允许 `repo: null`）。

## 3. 规格

### 3.1 未知键即拒（核心）

- 允许键的清单要是**模块内的单一事实**：一个导出的常量（如 `RECYCLE_PARAM_KEYS`），JSDoc `@param` 与校验器
  都从它取，别再出现「文档写五个、校验查四个」的漂移。
- 校验时机在 `apply` 求值（现读 `:604`）**之前**：dry-run 与 apply 必须同口径，不许出现「dry-run 能过、
  apply 才炸」或者反过来。
- 抛错文案必须**点名具体哪几个键不认识**（按字典序排、去重），并列出允许的键全集。
  理由就是 §1：我当时如果看到 `未知入参 "taskIds"；fleet.recycle 只接受 apply|taskId|limit|repo|allRepos`，
  9 秒钟前我就自己纠出来了，不用回收掉别人的分支。
- 消息前缀照现有风格：`fleet.recycle: …`。

### 3.2 不做什么

- 不加 `taskIds`（复数）支持。要批量就调用方自己循环单条——**回收是破坏性动作，单条一次是我的运行纪律**，
  本单不替它开批量口子。
- 不做类型之外的任何语义校验（比如「apply 时没给 taskId 就警告」）——那是改默认，见 §2.1。

## 4. 取证要求（缺一不可，且要原始输出）

1. **既有用例零改动**。回收路径的测试（现读 `worker/surface/recycle.test.mjs` 1375 行）里若有条用例
   本来就靠「未知键被忽略」活着，那条必须点名报给我，而不是悄悄改掉——那说明我在 §2 的判断错了。
2. **新增用例至少覆盖三形**：①`taskIds`（复数数组）当场抛错，且消息里同时出现「不认识的那个键名」和允许清单；
   ②多个未知键时全部点名且顺序稳定；③已知键传 `null` 仍放行（守住 §2.3）。
3. **反向取证**：把校验器摘掉，①那条用例必须变红；给原始 vitest 输出与退出码。
   还原后用 `git hash-object` 对 `HEAD:<path>` 证明干净。
4. 门禁：`plugins/fleet-console` 目录下 `node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run`
   全量绿（合并后基线 **60 files / 2238 tests**）；oxlint 在**仓库根**跑
   `node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console`。
   退出码只看命令本身，**禁止 `命令 | tail` 再读 `$?`**（管道那个码是 tail 的——我今天又栽过一次，
   还是同一个坑的变体）。

## 5. 额度（评审侧预授权，按实测收，不许留空额度当纪念碑）

现读 `b87ae21a`：`worker/surface/recycle.mjs` **854 / 900**，`worker/surface/recycle.test.mjs` **1375 / 1400**。

- 源文件预授 **900 → 950**；测试文件预授 **1400 → 1450**。
- 只准动这两格。额度表（`editor/size-budget.test.ts`）别重排、别顺手调别人的格子。

## 6. 硬禁令（照 F-730 起的规矩）

不许写主仓 `D:/project/orca-fleet-console/node_modules`；不许在插件目录跑 `pnpm install` / `pnpm exec` /
`pnpm run` / `check:changed` / `tc:web`；临时脚本一律写到仓库外（`%LOCALAPPDATA%/Temp/fleet-review/…`）；
分段提交、无 `git add -A`、无 `--no-verify`、不 push、不开 PR、不 force。
查不到 / 判不了就照实写「判不了」——**臆造的读数比失真的读数更危险**，这是我给你的一句话，也是我自己的。
