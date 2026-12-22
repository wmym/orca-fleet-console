# F-731 · `inject` 对已结束的轮次是静默丢的，却回 `ok:true` 并落一条 `task.injected`（第 1 轮）

立项侧：评审（Qoder Desktop 主会话）。base = 本文件落库那一笔。开工前先现读复核本稿每个行号，
发现位差**照现读做并在报告里点名**（我自己 brief 错过 5 次以上，最近两处见台账 §26）。

## 1. 真机起因（数我已经量过，你不必重做，但可用来自证前提）

今天 11:01–11:04Z 我在评审侧对 **T-177** 连发两次 `fleet.action inject`，两次都回 `ok:true`、
audit 都落了行，**但两次一个字都没送达**：

- `#14489` `headless_result`（`subtype:success`，11:01:20.750Z）与 `#14490` transition
  `running → wait_review`（11:01:20.752Z）在先；
- `#5873` injected（11:01:21.968Z，`textLength:1879`）与 `#5877` injected（11:04:27.698Z，
  `textLength:2257`）在后；
- **事件流 `#14491` 之后到我 11:05:03Z 手工驳回（`#14492`）之前，没有任何新事件**——
  既没有 `tool_call`，也没有 `headless_output`。一个读到 2.2KB 指令的 agent 不可能 4 分钟零动静。
  这就是"字进了一个进程已退出的 pane"的现证。

**这个坑代码里已经认识它了，只是只修了一半**：`worker/host/task-actions.mjs:1732-1734` 明写
"answer + failed：**不注入**——终端里的进程已退出，`sendText` 只会静默丢失（看板显示「已答复」而
agent 从没读到，**比报错更坏**）"。可同一段的 `:1730` 给 `inject` 定的规矩是"只注入文本，无状态迁移
（**任何状态都行**，只要有可注入的终端）"，模块头的动作契约表 `:26` 也只写
`| inject | 有 launched 记录 | 状态不变 | terminal.sendText 注入文本 |`。
⇒ **同一个已知 hazard，`answer` 有护栏（`:1743` 状态白名单 + failed 分支走 transition detail），
`inject` 一条都没有**：唯一的拒绝条件是"时间线没有 paneKey"（`:1776`），而 `wait_review`/`done`/`failed`
这些**轮次已经结束**的状态照样放行；`sendText` 一旦 resolve 就落 `task.injected`（`:1793`），
看板与 `fleet.why` 都显示"已注入"。

**为什么这条值钱**：它是评审/派发闭环里少见的"**假绿投递**"——我基于 `ok:true` + audit 行，以为
补救口径已经发给执行侧了，实际对方从没读到，而所有可见证据都说送到了。**这类失真比报错更坏**，
正是上面那句注释自己的措辞。

## 2. 本轮只做两件事

### 2.1 `inject` 动手前先判"这一轮还在不在"

判据要落在**时间线信号**上，不要落在"pane 是否被 close 过"上——现证：T-177 走的是
`agent_done → wait_review`，这条路上 `closeTaskTerminalsBestEffort` **不会**被调用（它只挂在
approve `:1368` / reject `:1408` / pause / cancel 上），所以 `task.terminals_closed`（`:1588`）
里根本没有那条 paneKey；**用"已关"当条件会完全漏掉本事故这一类**。可用信号是：

1. 任务状态在"轮次已结束"集合里（`wait_review` / `pending_approval` / `done` / `failed` /
   `launch_failed` / `cancelled`；`running` / `queued` / `paused` 放行），**或**
2. 时间线在**最近一条 `launched` 之后**出现过 `headless_result`（`events.kind`，见 `#14489` 的形状）。

命中就**拒绝发送**并返回可诊断结果（形状由你定，但要能一眼看出下一步该做什么，且**不得**落
`task.injected`）。正解路径要在返回文案里指出来：**`reject`（带 note）→ `answer`**——`answer` 的
failed 分支不注入，文本随 transition 的 `detail.text` 由调度器在续跑派发时作为新 prompt 交给 runner，
复用同一 worktree 与会话（F-206，注释在 `:1732-1736`）。

**状态集合与"哪条 kind 算轮次结束信号"必须单点定义并导出**（本文件既有风格就是把字面量集中在
`DEP_CHANNEL_STATES` / `ACTION_PAYLOAD_KEYS` 这类导出常量里），别在函数里散着写字符串。

### 2.2 用例补齐（只准新增，既有一行不改）

新增至少覆盖：① `wait_review` + 其后有 `headless_result` ⇒ `inject` 被拒、**没有** `task.injected`
审计行、返回体里指得 out 下一步（`answer`/`reject`）；② `running` 且 paneKey 可用 ⇒ 行为与今天**完全一致**
（仍走 `terminal.sendText`、仍落 `task.injected`）——这条防的是把正常通道一起焊死；③ 时间线有
`headless_result` 但状态仍是 `running`（续跑中途/事件乱序）⇒ 按你的判据取哪一个为准，**并在报告里
点名你选的优先级与理由**；④ `answer` 的既有两条路径（paused 注入、failed 走 detail.text）**行为零变化**。
反向取证：把 2.1 的守卫删掉，①那条必须变红（跟本仓 §2.1 mutation 的口径一样）。

## 3. 硬边界

1. **不改 `answer`/`resume`/`reject`/`approve` 的语义与状态迁移**，本轮只给 `inject` 加前置判据 +
   拒绝时的返回形状。`:1743` 那个 `answer` 白名单不要顺手"统一"掉。
2. `ACTION_TEXT_MAX = 4096`（`:126`）不动；paneKey 取法（`:1772-1779`）不动；
   `task.injected` / `task.answered` 两个审计 kind 的**已有行形状**不动（本轮只是让不该落的别落）。
3. **不碰 `worker/host/worktree-deps.mjs` 和它的用例**（F-729 正在改，撞车算我的），
   **不碰 `worker/host/orca-host.mjs`**（F-730 要改它），不碰 `recycle.mjs` / `scanDepsLinksViaWorktree`。
   本单的写域就 `task-actions.mjs` + 它的 `.test.mjs`。
4. 不新增 `fleet.action` 动作名，不进 `ACTION_PAYLOAD_KEYS`（`:261-272`）。
5. 不许在 `plugins/fleet-console` 跑 `pnpm install` / `pnpm exec` / `check:changed` / `tc:web` /
   `pnpm run`。判色**禁用 `命令 | tail`**（管道 `$?` 是 `tail` 的，台账 §23）。
6. 额度（**立项侧已现读并预先点名，别再自己判断**）：`worker/host/task-actions.mjs` 实测 **2072 行**、
   表内 `:2100`（`editor/size-budget.test.ts:45`）——离闸只剩 **28 行**；
   `task-actions.test.mjs` 实测 **3397 行**、表内 `:3400`（`:46`）——离闸只剩 **3 行**，
   而 §2.2 要求新增 ≥4 条用例，**必然撞闸**。所以本单闭集里**预先包含**这两格调额：
   `task-actions.mjs 2100→2150`、`task-actions.test.mjs 3400→3600`（都取"预期落点"向上取整到 50；
   你交付后我按实测复核，若实测更高我再补一笔）。**表里其余任何格子不许动**——上一波我立项时只数
   既有行数、没核额度表，合入即撞闸，账记在我头上（台账 §23/§26），这一波我不再欠第二次。

6b. 若你实跑后 `task-actions.test.mjs` 落在 3600 以内、`task-actions.mjs` 落在 2150 以内，就**只改
   这两格**并在报告里写实测值；超出预期落点就停下报告，别自己再往上调。
7. 分段提交：2.1 与 2.2 各一笔（守卫与实现同块就同一笔）；无 `git add -A`、无 `--no-verify`、
   不 push、不开 PR、不 force。临时脚本写到仓库外（`%LOCALAPPDATA%/Temp/fleet-review/f731/`），
   交付时工作树里不该有 scratch 文件。

## 4. 验收

- 套件口径同 F-729/F-730：用**仓库自带的 `vitest.config.ts`** 起；若你的依赖通道仍是
  `depsReady:false`（见 F-729 brief §1 末两条与台账 §25），**别去修主仓、也别自己造通道**——
  照实跑 `node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run worker/host/`
  并把真实退出码、文件数、哪半没跑写进报告。报**全量**文件数（不带过滤）：应当接近
  **60 个文件 / 2200+ 例**（我 11:0xZ 在 T-177 树里现跑 = 60/2209，EXIT=0，可作对照基线）。
- 报告里点名：你选的"轮次已结束"判据（状态集合 / `headless_result` / 两者优先级）、拒绝时的返回体形状
  与是否落审计、以及 ③ 那条乱序场景你怎么定的。查不到/判不了的就照实写判不了（台账口径）。
