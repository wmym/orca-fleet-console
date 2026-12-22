# F-733 · inject 的「本轮已结束」判据换成 run_id 归属（收 F-731 留的口子）

## 0. 一句话

F-731 落地的信号 2 用的是「最近一条 `launched` 之后出现过 `headless_result`」。这个边界**仓里已经写明不可靠**：
`worker/main.mjs:786-788` —— *"capture(sessionId) 会在 result 之后追加 launched，不能用「最后一条 launched 之后」当回合边界；
runId 相等才是同回合的可靠判据"*。本单把信号 2 改成按 **`run_id` 列归属**判定，并把规则来源写进拒绝消息里。

这条判据是我在 F-731 brief 里写的，**账记评审侧**：F-731 的子智能体按规格实现、点名了这个洞、没有擅自扩范围，处理是对的。

## 1. 真机代价（为什么不是纸面洁癖）

2026-12-13 当天：T-177 已结束的那一轮，我从看板 inject 了一段话，界面显示「已注入」且落了 `task.injected` 审计行，
而 agent 从没读到——`sendText` 对一个已退出的进程只会静默丢。F-731 的守卫合入后，同一动作被响亮拒绝
（审计 `task.injected` 计数 13 → 13，状态未变）。但旧判据在两种形状下会看错：

- **漏判（该拦没拦）**：`result` 入账后 `captureAgentSessionId` 又追加了一条 `launched`（`worker/main.mjs:350` 明写这条追加路径，
  且它沿用 `runId: lastLaunched.runId ?? null`）。此时「最后一条 launched 之后」是空的 ⇒ 守卫放行 ⇒ 又回到静默丢。
- **误判（不该拦却拦）**：续跑已经派发了新一轮（新 `run_id`），但时间线上旧轮的 `headless_result` 还在旧 launched 之后 ⇒
  旧判据会把当前这轮说成已结束，把一个活着的终端拦住。

## 2. 权威口径（照抄，别自己发明）

- `shared/fleet-protocol.mjs:92`：*"runId（F-601 事件可按 run 查询）：时间线只取 `events.run_id` 等于它的事件（一轮派发一条链）"*
  —— 一轮派发 = 一条 `run_id` 链，这就是同回合判据的出处。
- `shared/fleet-protocol.mjs:362`：store 的 `listEvents` 出口把库列名 `run_id` 投影成驼峰 `runId`。
- `worker/host/change-summary.mjs:293`：*"归属只认 `run_id` **列**：`payload.runId` 是 orca 工作区 id（续跑契约），
  两空间不许互换，缺列写 null 不兜底"*。
  ⇒ **本单判据只许用事件的 `runId` 字段（列），绝不许读 `payload.runId`。**
- 现成的同口径实现形状：`worker/main.mjs:793-803 findRoundHeadlessResult(events, roundRunId)` 从尾往前找 +
  `event.runId !== roundRunId` 就跳过；`roundRunId` 的取法见 `worker/main.mjs:835`（`headlessRoundFromTimeline`）。
  注意：`headlessRoundFromTimeline` 定义在 `worker/main.mjs`（入口层），**不要为了复用它而让
  `worker/host/task-actions.mjs` 反向 import `worker/main.mjs`**（会成环）。取 `runId` 就一行三元表达式，就地写。

## 3. 目标行为

现状（`worker/host/task-actions.mjs`，2143 行 / 额度 2150）：

- `:149 TURN_ENDED_TASK_STATUSES`、`:162 TURN_ENDED_EVENT_KINDS`、`:98 import { lastLaunchedIndex as findLastLaunchedIndex }`；
- `:601 function turnEndedSignal(task, events)` —— 信号 1 是状态集合命中（`:604-606`），**保持不变**；
  信号 2 是 `:607-617` 的锚点+顺序扫描；
- 调用点 `:1832 const launched = await lastLaunchedEvent(task.id)`（paneKey 由它取），
  守卫在 `:1840 const ended = turnEndedSignal(task, await store.listEvents(task.id))`，位置在 `sendText` 与任何
  `task.injected` 审计**之前**——这个先后次序不许动。

改成：

1. `turnEndedSignal(task, events, roundRunId)` 多收一个参数；调用点把**已经拿到的** `launched` 的 `runId` 列传进去
   （`typeof launched?.runId === 'string' ? launched.runId : null`）。**先核实** `lastLaunchedEvent` 返回的对象确实带驼峰
   `runId`（按 §2 的 `fleet-protocol.mjs:362` 应当带）；若实测不带，就改用 `store.listEvents` 的时间线自己取最后一条
   `launched` 的 `runId`，并在报告里写清你验到了什么——**不许臆造字段**。
2. **规则 A（有 `run_id`）**：信号 2 命中 ⟺ 时间线里存在 `kind === 'headless_result'` 且其 `runId === roundRunId`
   的事件。这条**不再依赖锚点位置**，从尾或从头扫都行（存在性判断），但消息里要点名规则 A。
3. **规则 B（`roundRunId` 为 null，历史行没盖列）**：退回今天的「最近一条 `launched` 之后出现过 result」判据，
   命中串里必须写明走的是兜底规则及其理由（例如 `（无 run_id 列，退回 launched 之后顺序判据）`）。
   规则 B 存在的唯一理由是：宁可多拦一次，也不要在信息不足时装作知道。
4. 拒绝消息继续给出路：`fleet.action reject`（`payload.note`）→ `fleet.action answer`（`payload.text` 同一段话），
   并保留 `F-206` 这条续跑契约引用。
5. 契约表 `:26` 那行（F-731 改成「有 launched 记录 且 这一轮还没结束」）按新判据再收紧一次措辞，把「同一 `run_id` 链」写进去。

### 3.1 不许做的事

- **不许**改 `TURN_ENDED_TASK_STATUSES` / `TURN_ENDED_EVENT_KINDS` 的取值集合（`launch_failed`、`cancelled` 是流转原因、
  不是状态；`shared/fleet-core.mjs:8-16` 只有 7 个状态——这个错我在 F-731 brief 里犯过，别再犯一次）。
- **不许**把守卫扩到 `answer` 分支（answer 的 failed 路径本来就不注入终端）。
- **不许**删或弱化 F-731 已有的任何用例语义，尤其 **③b「新 launched 重新锚定」**：这条在新判据下应当**继续通过**，
  而且它正是新判据优于旧判据的取证点（旧轮的 result 不许把新轮判死）。
- **不许**动 `injectOrAnswer` 里与本判据无关的分支；本单是判据替换，不是重构。

## 4. 验收

1. 用例矩阵（每条都要断言**拒绝消息里点名了规则 A 还是规则 B**）：
   - A-命中：同 `runId` 的 result 存在 ⇒ 拒。
   - A-漏判修复：result 入账**之后**又追加了一条同 `runId` 的 `launched`（§1 第一种形状）⇒ 仍然拒（旧判据在这里会放行）。
   - A-误判修复：旧轮 result（`runId` = R1）+ 新轮 launched（`runId` = R2），当前 launched 是 R2 ⇒ **放行**（保住 ③b）。
   - B-兜底：launched 无 `runId` 列 + 其后有 result ⇒ 拒，且消息写明走的是兜底规则。
   - `payload.runId` 相同但 `run_id` 列不同的两条链 ⇒ **不许**互相串台（守 §2 的「两空间不许互换」）。
   - 状态命中（信号 1）与事件命中同时出现 ⇒ 两段串都在消息里（沿用 `；` 连接）。
2. 反向取证：把规则 A 的 `runId` 相等条件摘掉（退化成「任何 result」），**具体哪几条**用例变红；
   再把整段守卫摘掉，套件变红；每一步都用 blob-hash 证明最终还原成 HEAD 一致。
3. 真机取证（这一条评审侧自己做，你不用跑）：合入后拿一个 `running` 任务做一次**正向**跨工作树 inject，
   应当一次成功且审计新增 `task.injected` 行——这是 F-730 欠的收口项。
4. 门禁：
   - 全量套件在 `plugins/fleet-console` 下用 vitest 绝对入口；oxlint 在仓库根、目标 `plugins/fleet-console`
     （命令照抄台账 L151）。只认命令自身退出码，禁止 `命令 | tail` 之后读 `$?`。
   - 基线对表：主线 **60 文件 / 2224 测试 / EXIT=0**、**120 文件 / 0 error / 2 warnings**。只许涨不许跌。
5. 报告里必须出现：你验到的 `lastLaunchedEvent` 返回对象字段清单（有/无 `runId` 都要写），以及任何与本 brief 不符之处。

## 5. 额度预授

| 文件 | 现状 | 额度 | 本单预授 |
|---|---|---|---|
| `worker/host/task-actions.mjs` | 实测 2143 | 2150 | **2200** |
| `worker/host/task-actions.test.mjs` | 实测 3558 | 3600 | **3650** |

`editor/size-budget.test.ts` 只准改这两格（注释沿用 `// 实测 NNN`）；**不许**碰同文件里 F-729/F-732 的
`worktree-deps*` 格子——同一波里若有别的单在改这张表，冲突要照实报，别自己挑一边。

## 6. 交付形态

分段提交，无 `git add -A`、无 `--no-verify`、不 push、不开 PR、不 force。临时脚本一律写到仓库外。
不许在 `plugins/fleet-console` 跑 `pnpm install` / `pnpm exec` / `check:changed` / `tc:web` / `pnpm run`；
不许往主仓 `node_modules` 写任何东西。
