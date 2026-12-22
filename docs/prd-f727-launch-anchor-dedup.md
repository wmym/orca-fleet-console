# F-727 · sessionId 补记有两个写侧，D83 的「就地更新」裁定只落了一半

状态：**第 1 轮已合入主线** `3039795e`（评审侧独立复核，实测见 §6）。真机对账见 §6.4。

## 1. 立项

同一个动作——「任务时间线里那条 `launched` 的 `sessionId` 从 null 填成真 id」——仓里有**两家写侧**，
一家已按 D83 的裁定改成就地更新，另一家还在插新行：

| 写侧                                                          | 通道                     | 触发时机                    | 写法                                                       |
| ------------------------------------------------------------- | ------------------------ | --------------------------- | ---------------------------------------------------------- |
| `worker/scheduler/fleet-scheduler.mjs:910` `captureHeadlessSessionId` | result 回流（:875 调用） | 无头底座一条 result 落账后  | **先 `setEventPayload` 就地更新**，store 不支持才退回追加     |
| `worker/main.mjs:298` `captureAgentSessionId`（JSDoc 从 :281）| `agent.status.changed`   | 宿主每次状态变化带 sessionId | **一律追加一条新 `launched`**（`:347` 收口）                 |

D83 的原话就在 `fleet-scheduler.mjs:932-939`：

> D83：`sessionId: null → 真 id` 这一档**就地更新那一条 launched**，不再插第二条。
> ……补记是它的第一次填充、不是新一轮运行——再插一条就让「一条一运行」变成
> 「一条一运行 + 一条噪声」（真机 T-126 同 pane 两条 launched 的形状）。

而 `captureAgentSessionId` 的 JSDoc（`main.mjs:282-286`）还写着：

> 事件是 append-only（store.appendEvent），所以策略是**追加一条新 'launched' 事件**

这个前提被 D83 自己推翻了：`setEventPayload` 早在 store 契约里（`fleet-store.mjs:733` 的
`@property` 声明 + `:1349` 的实现，注释还专门指回 `captureHeadlessSessionId`），连 `main.mjs`
自己造的内存替身都实现了一份（`main.mjs:2756`，注释「对齐 sqlite setEventPayload（D83 launched
补记就地更新）」）。也就是说：**能就地更新，只是这家没改。**

### 1.1 硬证据（只读 `fleet.db`，2026-12-13）

- `kind='launched'` 全库 **376 行**；按 `(task_id, run_id, payload.paneKey)` 归组有 **129 组 >1 行**、
  覆盖 **336 行** → **207 行是重复**（占 launched 的 55%），命中 **128 个任务**。
- 最多的 T-132 同 run 同 pane **4 条**；T-100–T-110 一片 x3。
- **当天仍在发生**：12-13 落在重复组里的 launched 有 **8 行**。
- 当日真机复现（T-167，post-D83 / post-D85 / post-F-725 / post-F-726）：
  - `12758` 05:46:46.971 `run_id=de6f5bf8…` `paneKey=term_0c823051…` `sessionId:null`
  - `12759` 05:46:48.996 同一 `run_id` 同一 `paneKey`，`sessionId=78766951-6484-480a-8553-f34653403f9e`
  - 写侧只能是 `captureAgentSessionId`：另一家只在 result 回流时跑（`fleet-scheduler.mjs:875` 在
    `ingestBatch` 的 result 分支里），而该回合到取证时刻 `headless_result` 行数 **0**。

### 1.2 危害的**真实**边界（先把 §13.2 写重的部分订正掉）

这条补记历史上确实咬过收口 latch——D85 把 roundId 从「最后一条 launched」改成「本回合开启者那条」
就是因为「补记行把本轮 working 置位拆掉」造成真机 151 条 `done_ignored`。**但那条路现在有三道防线，
本单不许拿它当立项理由**：

- `done-latch.mjs:startsNewRound`：只有 `resumed:true` 或终端键变了才翻回合，同 paneKey 的纯
  sessionId 补记明确不算新回合；
- `ROUND_NON_DONE_EVIDENCE_KINDS` 只有 `headless_output` / `tool_call`，`launched` 被点名排除
  （注释：「派发与状态机噪声」），补记行伪造不出 working 证据；
- 面板轮次分组 `board.tsx:runGroupsOf` 按 `runId` 归组，不按 launched 行数，长不出幽灵回合。

T-167 那条 8ms 后的 `done_ignored(no_working_seen)` 是宿主初始快照 done（T-57/T-51 的形状），
与补记行无关。**剩下的真实危害在账本面**：

1. `listEvents` 的契约里「一条 launched = 一次运行」不再成立。F-725 新加的
   `headlessRoundFromTimeline` 取的是**最后一条** launched 的 run 归属（靠 F-601 的沿用才没塌），
   任何按 launched 数回合的新代码（`fleet.why` 决策链、成本看板）会直接读到假回合。
2. `countEventDuplicates`（D83 就有的读数）被这 207 行长期污染，「无重复」这条真机验收信号失真。
3. 同一条锚点在库里以两种形状存在（null 行 + 填充行），于是所有「取锚点」的代码都得自己写倒扫循环
   跳过噪声——`observer.mjs:1133`、`fleet-scheduler.mjs:320`、`main.mjs:305` 已经各写了一份。
4. 文档债：`main.mjs` 的 JSDoc 断言了一个已被推翻的 store 前提，后来人会照它继续加追加。

非目标：**不回溯 207 条历史行**（与 F-725 的旧账不回溯同口径）；不动 D84/D85 的三道闸
（`judgeObservedSession` 的 fill / lost / displaced 判据一家都不改）；不改续跑判据
（`planResumeDispatch` 读「最后一条 launched 的 sessionId」，就地更新后那条还是它）；
不新建第三套锚点写侧；不动面板与协议面（仍 **16 请求 + 1 事件**）。

## 2. 口径

### 2.1 主修：`captureAgentSessionId` 改为「就地更新优先」

`main.mjs:298-347` 的追加段改成与 `captureHeadlessSessionId` **同形**的三级判定，顺序与兜底逐条对齐：

```ts
// judgeObservedSession 判成 fill 之后：
if (
  typeof store.setEventPayload === 'function' &&
  Number.isInteger(lastLaunched.id) &&
  (await store.setEventPayload(taskId, lastLaunched.id, { ...prev, ...paneKey 兜底, sessionId }))
) return
await store.appendEvent(taskId, 'launched', { ...prev, ...paneKey 兜底, sessionId },
  { runId: lastLaunched.runId ?? null })
```

- **落点自选，但两条依赖边界不许破**：可以直接在 `main.mjs` 里改形；也可以把「fill → 就地更新 →
  否则追加」收敛成一个单点写入函数放新模块（如 `worker/host/session-anchor.mjs`，两家都已经在
  从 `worker/host/orca-runner.mjs` import `judgeObservedSession`，放这儿或引一个新模块都不新增
  跨层依赖边）。**唯一禁止**是让 `worker/observer/**` 静态依赖 `fleet-scheduler.mjs`（D12）。
- paneKey 兜底（`prev.paneKey` 缺失时用事件里的 `event.paneKey`）必须一起进就地更新的 payload，
  不许只补 sessionId 把兜底丢掉——那是续跑反查的依赖。
- `setEventPayload` 返回假值（改不到行）/ store 没实现 / 事件 id 不是整数 → **退回追加**，
  行为与改动前逐字相同（内存替身与老库的形状）。
- JSDoc 里「事件是 append-only」那句**必须删掉并改写**成真实契约（`setEventPayload` 可用，
  D83 已定「补记就地更新」，追加只是兜底）。留着它比不改代码更坏。

### 2.2 守卫：一条 launched = 一次运行

- 用例断言 `agent.status.changed` 带 sessionId 之后：时间线里同 `(task_id, run_id, paneKey)` 的
  launched **恰好一条**，且它的 payload 带上了 sessionId；`countEventDuplicates` 为 0。
- 三条不许退化的既有形状各要有用例：`lost` 与 `displaced` 仍**既不追加也不就地改**
  （只落 `session.displaced` 审计，且审计仍**只此一家**、不与 runner 双发）；
  已带同一 sessionId → 直接跳过不刷屏。
- 兜底分支用例：store 无 `setEventPayload` → 仍然追加（断言行数 2），钉住「老 store 行为逐字不变」。
- 回合稳定性用例：补记前后 `agentRoundIdFromEvents` 与 `headlessRoundFromTimeline` 的 roundId
  必须是**同一个值**（改成就地更新后时间线只剩一条 launched，这两家本来就该相等）。
  **不许顺手把这两家统一成一个实现**——那是另一单。
- 续跑链要真跑一次「补记后立刻走续跑认领」的断言（读到的锚点就是被就地更新的那条），
  不许只用「行数等于 1」代替。

### 2.3 体积闸约束（F-726 刚落地的执法）

`plugins/fleet-console/editor/size-budget.test.ts` 现在是真的会红的闸：

- `worker/main.mjs` 额度 **2900**、实测 **2862**——只剩 **38 行余量**。若改动让 main.mjs 超标，
  **只许把逻辑挪进新模块**，不许抬额度，也不许去削别的文件凑数。
- 新增文件走默认档：源 **400** / 测试 **600**。守卫文件自己也计入扫描，别想着豁免。
- 预算表里**不许出现幽灵条目**：改了文件名而表里还有旧键 → 红。

### 2.4 台账

- 仓库根 `FLEET-CONSOLE-PRD-FIX-TREE.md` §13 的候补条目改为「已由 F-727 立项收口」。
- §13.2 的「干扰状态机」推理已由 §13.3 订正，**不要回去改 §13.2 正文**（它记的是当时的取证过程）。
- 本 PRD 第 1 轮合入后由评审侧回填（提交表 + 验收实测 + 派发记录）。

## 3. 验收

- 单测从插件目录跑：`cd plugins/fleet-console && node ../../node_modules/vitest/vitest.mjs run`
  全绿（**基线 = 主线 tip 现跑现取**，F-726 合入后是 51 文件 / 2065 用例，别照抄更旧的数字）。
  新增用例数在提交说明逐条点名。
- lint 从仓库根跑：`node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console`
  保持 **0 error**；既有 2 条 `fleet-hooks.mjs` ↔ `orca-runner.mjs` import-cycle warning 不许动，
  **也不许因为新模块新增第三条**。
- **变异验证两条**（F-723 / F-726 同口径，提交说明点名跑的是哪两条、红成什么样、结果如何）：
  1. 把 §2.1 三级判定里 `setEventPayload` 那一档整块删掉（只留追加）→「恰好一条 launched」那条用例必须红；
  2. 把 `judge.action !== 'fill'` 的闸门改成恒真 → `displaced` 那两条用例必须红。
- `git diff <base>...HEAD -- plugins/fleet-console/editor/` 应为空（本单纯 worker 侧，面板不动）；
  协议面仍 **16 请求 + 1 事件**；`dedup_key` 构成不动；历史 launched 行**一条都不许删或改**。
- 真机对账由评审侧跑，不进子智能体验收：合入并冷启 worker 后，新派发任务的 launched 行数应等于
  回合数（不再是 2×）。
- 提交纪律：分段提交（主修 / 守卫用例 / JSDoc 与台账各一笔）、禁 `git add -A`、不改 git config、
  不 push、不 `--no-verify`。

## 4. 派发拆单

| 轮次 | 范围                                                  | 前提                  |
| ---- | ----------------------------------------------------- | --------------------- |
| 1    | §2.1 写侧改形 + §2.2 守卫用例 + §2.3 体积约束 + §2.4 台账 | F-726 第 1 轮已合入主线 |

一轮做完不拆轮：改动面是 `main.mjs` 一个函数 + 用例 + JSDoc。**第 2 轮候选本单严禁顺手做**：
把 `captureHeadlessSessionId` / `captureAgentSessionId` 的「倒扫找最后一条 launched」三处重复
收敛成单点（牵动 D12 依赖边界与 observer 的对拍用例，要先量 import-cycle 执法面）。

派发口径：`qoder-cli`、`model=Efficient`、`timeoutSec=1800`、`maxTurns` 走 D17 默认档、
`base` 显式钉本 PRD 的提交 sha。

## 5. 风险

- **就地更新会不会丢续跑锚点**：续跑读「最后一条 launched」，就地更新后那一条就是它，且 `run_id`
  列不变；真正的历史风险在追加路径上（`session.displaced` 把空壳写成锚点，D84 已治）。所以 §2.2
  要求「补记后立刻走续跑认领」必须真跑，不许只断言行数。
- **改 JSDoc 比改代码更容易被漏**：那句错误前提是这条债的根。评审侧对着 §1 的两段引文核。
- **与 F-725 的相互作用**：`headlessRoundFromTimeline` 取最后一条 launched 的 run 归属；改形之后
  「最后一条」与「唯一一条」重合，§2.2 的 roundId 稳定性用例就是为此钉的桩。
- **38 行余量**：main.mjs 超标会让 F-726 的闸红，子智能体可能顺手抬额度绕过——§2.3 已写成禁止项，
  评审侧对着预算表 diff 核。

## 6. 第 1 轮落地回填（评审侧，2026-12-13）

### 6.1 提交与合入

| 提交        | 内容                                                             |
| ----------- | ---------------------------------------------------------------- |
| `51bcd8ae`  | 主修：`captureAgentSessionId` 改三级判定（就地更新优先）+ 四条 F-206/一条 D85 用例按新契约翻转 |
| `1024a0c0`  | 守卫用例：新增 `worker/main-session-anchor.test.mjs` 11 条（§2.2） |
| `6aef0e83`  | JSDoc 改掉 append-only 前提 + 仓库根台账 §13 转「已立项收口」      |
| `563d69e6`  | 守卫用例 import 折行（oxfmt printWidth 100）                       |
| `3039795e`  | `--no-ff` 合入 `feat/fleet-console`                                |

派发：T-168（`qoder-cli` / `Efficient` / `timeoutSec=1800` / `maxTurns=200` 默认档 / base `97bf8b48`），
06:34:46Z 建单、06:34:52Z 放行、06:49:55Z 落 `wait_review`（86 回合）。本地项目不在 fork+PR 映射里，
approve 只返回 `prError` 跳过 PR 创建，合入由评审侧手工做。

### 6.2 评审侧独立读数（不复用子智能体自报）

- 边界：`git diff 97bf8b48...HEAD -- plugins/fleet-console/editor/` 为空；`shared/`、
  `worker/host/orca-runner.mjs`、`worker/observer/done-latch.mjs` 三处 diff 全空 → 协议面仍 16 请求 + 1 事件、
  D84/D85 判据一字未动。diff 全文 grep `deleteEvent|DELETE FROM|UPDATE events|prune` 无命中 → 历史 207 条未回溯。
- 形状：`main.mjs:341-356` 的 `next`（paneKey 兜底 + sessionId）由就地更新与追加**共用同一对象**，
  三级判定条件为 `typeof store.setEventPayload === 'function' && Number.isInteger(lastLaunched.id) &&
  (await store.setEventPayload(...))`，与 `fleet-scheduler.mjs:936-941` 逐条同形；追加段仍带
  `{ runId: lastLaunched.runId ?? null }`（F-601 沿用）。
- 落点：守卫文件放在 `worker/` 根而非 `worker/observer/`，理由写在文件头——它要静态 import
  `fleet-scheduler.mjs` 跑 `planResumeDispatch`，而 `entry-module-graph.test.mjs` 的 D12 扫描覆盖
  `worker/observer/**` 全部 .mjs。放 observer 目录会把 D12 自己弄红，这个取舍是对的。
- 体积：`worker/main.mjs` 2862 → 2871（额度 2900，未抬）；`size-budget.test.ts` **整文件 diff 为空**，
  新文件 `main-session-anchor.test.mjs` 303 行走默认测试档 600，预算表无幽灵条目。
- 套件：主线 tip 基线 51 文件 / 2065 用例 → 分支 52 文件 / **2076** 用例，+1 文件 / +11 例，
  与 §2.2 清单逐条对得上（fill 4 + 兜底 3 + lost/displaced 2 + 续跑认领 1 + 回合稳定 1）。
  续跑那条是真跑：`planResumeDispatch(events)` 返回 `{sessionId:'sess-A', workspaceId:'w1', paneKey:'term-1'}`
  并断言 `rows[0].payload.sessionId === plan.sessionId`，不是拿行数代替。
- lint（仓库根）：104 文件 / 15 rules / **0 error / 2 warning**，仍是 `fleet-hooks.mjs` ↔ `orca-runner.mjs`
  那两条既有 cycle，新模块没带出第三条。

### 6.3 变异复核（评审侧自己跑，跑完 `git checkout --` 还原并核 `git status` 干净）

1. 删掉 `main.mjs` 三级判定整档（只留追加）→ **9 红 / 115 绿**，含 §3 点名的「补记后同
   (task, run, paneKey) 的 launched 恰好一条」（`expected [ Array(2) ] to have a length of 1 but got 2`），
   另带 paneKey 兜底、续跑认领、roundId 稳定与 main-wiring 的 F-206/D85 接线四条。
2. 把 `if (verdict.action !== 'fill')` 改成恒放行（`if (false)`）→ **4 红 / 120 绿**，正是 §3 要的
   lost 与 displaced 两条（`expected 'sess-B' to be 'sess-A'`：锚点被进程级 id 顶掉）加 main-wiring
   的两条同族用例。注：§3 原话「改成恒真」按字面会让 displaced 用例反而继续绿（它早退就不写锚点），
   评审侧按立法意图取「闸门恒放行」这一档跑，两种方向的红灯集合都已核过。

### 6.4 真机对账

- **合入前的活样本就在本单自己身上**：T-168 首轮 06:35:03.309 落 `launched(sessionId:null)`（事件
  `12861`），1.8 秒后 06:35:05.117 同 run `ee0aecaf` 同 paneKey `term_0b949edf…` 又落
  `12862 launched(sessionId=f7ac51b1…)` —— 旧写侧的追加形状。当天 T-164 / T-165 / T-166 / T-167 / T-168
  五个任务清一色「2 条 launched 对 1 个 distinct run」。
- 合入前全库尺数（只读 `fleet.db`，脚本 `fleet-review/f727/f727-reconcile.mjs`）：
  `launched_total=378 groups=170 dup_groups=130 dup_rows=208`。
- **合入后判据已核**（`3039795e` 合入、worker 冷启加载新代码之后新派发的探针任务 T-169，只读同一
  `fleet.db`）：
  - 同 `(task_id, run_id, payload.paneKey)` 的 launched **恰好一条**：`select task_id, r, p, count(*)`
    对 `task_id='T-169'` 返回 `n=1`，行 `12961`、`at=2026-12-13T06:55:40.366Z`（= 派发瞬间，未被补记
    时间顶掉），payload 已带 `sessionId=46177dc4-367e-476c-8376-22436d34b20d`（run
    `identity:wt2:local:db126001…`、paneKey `term_3c928165-0519-4187-a020-32bcf92467f3`）。对照 §6.4
    第一条 T-168 的「12861 空 + 12862 带 id」两行形状，这里是一条行原地长出了 sessionId。
  - `dup_rows` 对新增任务不再增长：全库尺数 `378→379 launched / 170→171 groups / 130→130 dup_groups /
    208→208 dup_rows`。新增的那一条自成新组、没有将任何组推过 `count>1`；脚本对
    `first_at >= 2026-12-13T06:54:00` 的重复组枚举为空。历史 130 组是修复前的存量，本单不回溯清洗。

### 6.5 两条后续取证（评审侧回填，2026-12-13）

**(1) 就地补记之后又真机撞上 displaced，锚点照样没动**——比 §6.4 的静态对拍更硬：

- `audit 5382 2026-12-13T06:56:34.086Z kind=session.displaced via=agent.status.changed
  detail={taskId:T-169, anchorSessionId:46177dc4…, observedSessionId:e64bd179…,
  paneKey:a6cca4b6-8fd1-…}`。
- 同一时刻之后再读 `events where task_id='T-169' and kind='launched'`：**仍然只有 12961 一条**，
  `at=2026-12-13T06:55:40.366Z` 未变、`payload.sessionId` 没被 `e64bd179…` 顶掉。

即 §2.1（就地更新优先）与 §2.2（displaced 绝不动锚点）两条闸在同一次真机运行里同时兑现。
全库 `session.displaced` 分布 12-09 14 条 / 12-10 5 条 / 12-11 1 条 / 12-13 6 条
（T-164–T-169 各一条，`via` 清一色 `agent.status.changed`）——**displaced 是常态而非边角**，
这道闸的必要性有账。

**(2) 证据从单任务升到双任务并发**：07:03:41Z 派 T-170、07:08:32Z 派 T-171（两条都在本单合入、
worker 冷启之后），`events where kind='launched' and task_id in ('T-170','T-171')` →
**各恰好 1 条**（行 12979 / 13035），`payload.sessionId` 派发瞬间就已填，`paneKey` 各自独立。
全库尺数 `381 launched / 173 groups / 130 dup_groups`——并发两单**没有新增任何重复组**。

⚠️ **口径提醒（本文件历史读数只写了 `dup_rows`）**：三个定义别混——
`dup_groups=130`（组数）、`dup_extra = Σ(c−1) = 208`（多出来的行，§6.4 那个 208 是它）、
`dup_rows_in_groups = Σc = 338`（组内总行数）。338 − 130 = 208，同一份数据的两种说法，
**不是回归**。今后引用统一写 `dup_groups / dup_extra / dup_rows_in_groups` 三件套。

→ 第 2 轮（把本单刻意没顺手做的「倒扫找最后一条 launched」8 处收成 `worker/host/launch-anchor.mjs`
  单点）见 [`prd-f727-launch-anchor-single-point.md`](./prd-f727-launch-anchor-single-point.md)。

### 6.6 第三次取证 + 「重复」这个词到底在数什么（评审侧回填，2026-12-13 08:1xZ）

T-172（第 3 轮收尾单）合入后，`events where kind='launched'` 的尺数现读：
`total=382 / distinct task_id=159 / dup_groups(by task_id)=137`，而 T-169–T-172 **四单连续各恰 1 条**
（行 12961 / 12979 / 13035 / 13301，`at>=06:54Z` 的新增 dup 组 = 0），其中 T-170 与 T-171 是并发两单。
第三个连续真机样本，也是第一个落在「同仓刚合完两单」的树上。

**但 §6.5 那句「全库尺数 381/173/130」别再引用了——它没写分组键，而分组键决定结论。** 现读三种口径：

| 口径 | dup_groups | dup_extra | dup_rows_in_groups | 语义 |
| --- | --- | --- | --- | --- |
| 按 `task_id` | 137 | 223 | 360 | 同一任务多条 launched —— **混了两件事** |
| 按 `(task_id, runId)` | 129 | 211 | 340 | 同一次 run 记了两条 = **本单修的那个缺陷** |
| 同一次 run 且 `sessionId` 也相同 | 4 | — | — | 12-08/12-09 遗留，最晚 10:38Z，之后为 0 |

拆开看才明白按 `task_id` 为什么虚高：多出来的行**几乎全是「一次派发写两条」**——同 `runId`、
同 `paneKey`、相隔约 3 s，第一条 `sessionId:null`、第二条填好（T-164 行 12447/12448 是标本）。
观察者先看见「起了但还不知道 session」，再看见「知道 session」，两条都落成了 `launched`。
这正好解释缺陷为什么只在「有 salvaged 前序 run」的任务上咬人：倒扫要在这两条里挑一条。
**修复后的形状**是 T-169 起每条 launched 落库瞬间 `sessionId` 就已填、且一次派发只落一条。

真·重派（一个任务多个 `run_id`）全库只有 **10 个任务**：T-18/22/23/31/34/51/66/126/135/145，
最晚 T-145——**波 25–28 一单都没有**。另有 14 条 launched 的 `run_id` 列为空；`dedup_key` 列
在 launched 上全库为 null，本插件没用它去重（想去重得走写入侧，别指望这列）。

→ 今后引用统一写「按 `(task_id, runId)` 的 dup_groups」并给出口径；只写 `dup_groups=130` 会被
读成「还有 130 次重复派发」，而真相是 130 次**单次派发双记**、且修复后不再发生。
