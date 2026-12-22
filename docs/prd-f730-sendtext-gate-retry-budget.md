# F-730 · 注入通道的"撞门重试"要按宿主实测延迟给预算（第 1 轮）

立项侧：评审（Qoder Desktop 主会话）。base = 本文件落库那一笔。开工前先现读复核本稿每个行号，
发现位差**照现读做并在报告里点名**（台账 §23/§24 记着我自己错过的次数）。

## 1. 真机起因（数我已经量过，你不必重做，可用来自证前提）

`worker/host/orca-host.mjs`（现读 327 行）的 `terminal.sendText` 包装在 `:269-285` 做了三件事：
先 `terminal.focus`（`:271`）→ 送字（`:276`）→ 若撞上 `:279` 那两道门（`outside the active worktree` /
`no active worktree is available`）就 `setTimeout(…, 500)`（`:282`）后**只再试一次**（`:283`）。
**现读校准（F-730 立项当晚在主线复核）**：`orca-host.mjs` 实为 **326 行**、`orca-host.test.mjs` 实为
**327 行 / 20 条 `it(`**（用例数对，总行数各差 1）；`:269` 是 `sendText: async (params) => {`、
`:279` 是那道门判据的正则、`:282`/`:283` 与本稿一致；`:263` 结尾一句就是"只在撞上这两道门时重试一次，
避免重复送字"——**代码与它自己注释的不一致是原样存在的，不是我没读到**。§3 边界 4 的额度换算不受影响
（326→350 / 327→350）。

问题在**时长与次数**，而写代码的人自己知道正确答案：同一个函数的注释 `:260-262` 写着
"实测同帧 sendText 仍撞门、**隔 4s 就通过**"（2026-12-08 T-31/T-34 的账）。**500ms 的单次重试和它
自己的注释不一致**，所以真机上这条链路仍然是失败常态。

我今天的现证（生产库，`fleet.db`）：评审侧对**正在跑**的 T-177 发 `fleet.action inject`，包装整条流程
（focus→撞门→500ms→再撞门）跑完仍报 `terminal is outside the active worktree`；audit `#5836`
（10:41:09Z `task.focused`）之后**没有** injected 行。直到 10:44:17Z 我另起一次 `fleet.action focus`
（`#5853`）、1.03s 后重发，才进去（`#5854` `task.injected`，`textLength:1375`）。同一条 paneKey
（事件 `#14224` `term_b48aa87d-…`）上 `focus` 一直成功 ⇒ 定位 paneKey 的机制没问题，卡的只是宿主对
"写终端时工作树是否 active"的归属判定要等渲染器导航回报。

**为什么既有套件看不见这件事**：`worker/host/orca-host.test.mjs`（现读 328 行 / 20 条 `it(`）在
`:111-135` 把 fake 设成"第一次 `terminal.sendText` 抛门、第二次就放行"，并断言
`calls == ['terminal.focus','terminal.sendText','terminal.sendText']`（`:135`）——**用例钉死的恰好是
真机上不够用的那个形状**。这是"fake 比真机宽容"的老坑，本单要把它改成能表达"连续撞门"的形状。

## 2. 本轮只做两件事

### 2.1 重试改成有界预算内的轮询

把"`:282` 等 500ms + `:283` 只试一次"改成**在总预算内轮询**：预算与步进取常量并**导出**
（建议 `SEND_GATE_BUDGET_MS = 4000`、`SEND_GATE_STEP_MS = 400`，即最多 ~10 次；数值由你按上面的
现证定，但要在报告里写出你为什么选它）。`:279` 的门判据（那两个 message）保持不变，其它错误照旧
立即上抛（`:280`）。

**一条安全前提，必须先确认再动手**：撞门必须真的是"未写入"，否则重试就是对 agent 会话重复送字。
`grep`/现读宿主侧 bind 点在注释 `:255-257` 引的 `plugin-host-method-bindings.ts:199-208`
（**那组宿主行号是注释转引、我没复核，你手上也没有宿主源码就别硬找**）；退而求其次的判据是可靠的：
只有**抛异常**（撞门）才重试，一旦 `terminal.sendText` 返回（含 `accepted:false`）就**绝不**再发第二遍，
并且要有一条用例把"第二次返回 `accepted:false` 时不再重试、整体只送一次"钉住。若你判定不了宿主语义，
照实写"判定不了"，别编（台账 §23/§24 的口径）。

### 2.2 用例补齐（只准新增，既有一行不改）

新增至少覆盖：① 连续撞门 K 次（K≥3，要超过旧的"一次重试"）后成功 ⇒ 断言 `terminal.sendText` 被调
K+1 次、`text` 参数每次都相同、且**只投递一份**（用 fake 记录收到的 text 计数）；② 预算耗尽仍撞门 ⇒
上抛，错误文案保留宿主原句，并追加"已重试 N 次 / 耗时 ~预算"这类可诊断信息；③ 第二次就返回
`accepted:false` ⇒ 不再重试（§2.1 的安全前提）；④ `terminal.focus` 抛不可用（`:142-156` 那条既有路径）
行为不变；⑤ 非门错误（例如 `host call 失败 [capability_missing]`）立即上抛、不进入轮询。
**别用真 4s 计时器把套件拖慢**——用假计时（注入 `sleep`/`vi.useFakeTimers`，选一种和这文件既有风格
一致的）或把预算做成可注入参数，报告里点名你选了哪种。

## 3. 硬边界

1. 不改派发/注入语义：`fleet.action inject|answer` 的状态迁移、`task.injected` 审计形状、paneKey 取法
   （`worker/host/task-actions.mjs:1772-1779`）都不动；`ACTION_TEXT_MAX = 4096`（`:126`）不动。
2. **不碰 `worker/host/worktree-deps.mjs` 和它的用例**——同一时段 F-729 正在改它，撞车算我的账。
3. 不新增 `fleet.action` 动作、不进 `ACTION_PAYLOAD_KEYS`（`:261-272`）；不碰 `recycle.mjs` /
   `scanDepsLinksViaWorktree`。
4. 既有用例**零改动**；`editor/size-budget.test.ts` 里**没有** `orca-host` 的格子（我现读确认），要加
   就取实测行数向上取整到 50（327→350 / 328→350），且**不许动表里任何别的格子**。
5. 不许在 `plugins/fleet-console` 跑 `pnpm install` / `pnpm exec` / `check:changed` / `tc:web` /
   `pnpm run`。判色**禁用 `命令 | tail`**（管道 `$?` 是 `tail` 的，台账 §23）。
6. 分段提交：2.1 与 2.2 各一笔（守卫与实现同块就同一笔）；无 `git add -A`、无 `--no-verify`、
   不 push、不开 PR、不 force。临时脚本写到仓库外（`%LOCALAPPDATA%/Temp/fleet-review/f730/`），
   交付时工作树里不该有 scratch 文件。
7. 你的工作树依赖通道若仍是 `depsReady:false`（纯 junction 连 vitest 都起不来，见 F-729 brief §1 末
   两条），**别去修主仓、也别自己造通道**——照实跑
   `node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run worker/host/` 并把真实退出码、
   文件数、以及"哪半没跑"写进报告。这条单子在 F-729 合入之后派出，正是拿真机再验一次那条修复是否生效。

## 4. 验收

- 评审侧口径：合入后由我在主线现跑全量套件 + oxlint，并**真机再发一次跨工作树 inject** 取证（这次应当
  一次成功、audit 有 injected 行）。做不到真机取证就不算收口。
- 报告里点名：你选的预算/步进数值与理由、宿主"撞门未写入"能否确认（确认不了要照实写）、以及你是否
  改动了 `:254-263` 那段注释让它和新常量对齐（**建议改**：注释与代码不一致正是这次踩坑的成因）。
