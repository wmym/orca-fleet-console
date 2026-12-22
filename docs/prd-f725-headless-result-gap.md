# F-725 · 无头收口把探针读到的 result 丢在地上（用量静默不入账）

状态：第 1 轮已落地并合入 `feat/fleet-console`（2026-12-13）。第 2 轮未开工。

## 1. 立项

来源：F-724 第 2 轮回填时记下的遗留观察（`docs/prd-f724-unmanaged-sessions.md` §8 末条）——
T-165 的 `runs.turns/tokens` 是 null，而同一批派发的 T-164 记到 62 回合。查下去发现这不是记账
抖动，是**数据面有一个静默丢失窗口**：探针已经从终端里读到了 result 行，然后把这个结果丢掉了。

### 1.1 硬证据（只读 `fleet.db`，2026-12-13）

T-164 与 T-165 都是 `qoder-cli`、都是 `exit_reason=agent_done` 收口、都经 `main` 的
`agent.status.changed` 通道（不是调度器 tick 的 settle 通道——后者的 transition detail 带
`payload.source:'headless_result'`，T-165 的 detail 是宿主原始 payload）：

| 任务    | 收口时刻（UTC）      | 本回合 `headless_result` 行 | `runs.turns/tokens` | `result_probe_failed` 审计 |
| ------- | -------------------- | --------------------------- | ------------------- | -------------------------- |
| T-164   | 04:20:34.387         | 有（turns 62）              | 62 / 0              | 无（正常）                 |
| T-165   | 04:34:47.616         | **没有**                    | **null / null**     | **也没有**                 |

「收口了、既没入账、也没留审计」就是本单要修的形状。全库口径（`agent_kind='qoder-cli'` 且
`transition.reason='agent_done'`）：

| 日期       | 收口数 | 本回合无 `headless_result` |
| ---------- | ------ | -------------------------- |
| 2026-12-08 | 37     | 10                         |
| 2026-12-09 | 83     | 24                         |
| 2026-12-10 | 5      | 0                          |
| 2026-12-11 | 1      | 0                          |
| 2026-12-13 | 2      | **1（就是 T-165）**        |

12-09 之前那批是 D24/D83 之前的历史形状，当时库里**有**对应审计：`agent_event.result_probe_failed`
共 15 条，全部落在 12-09 09:36 之前（14 条 `no_result_line` + 1 条 `result_line_partial`），
之后一条没有。也就是说：探针会失败是已知的、过去有痕迹；**现在的版本是失败了却不吭声**。

### 1.2 排除法（为什么只剩「读到了却丢掉」这一条）

`worker/main.mjs:1889-1934` 的 done 收口块：`task?.status === 'running'` 才跑探针，探针结论只有
四个分支会被记录或改变路径——

- `status:'error'` → 改判 error 路由（T-165 走的是 `agent_done`，没发生）；
- `status:'failed' && deduped !== true` → 落 `result_probe_failed`（T-165 没有这条审计）；
- `status:'failed' && deduped === true` → 需要同一 `taskId|paneKey|roundToken` 先前有一条在飞探针，
  而 T-165 早先两个 done 都被 D16 latch 以 `no_working_seen` 挡回（审计 `agent_event.done_ignored`
  在 `probe` 块**之前** return），探针从没跑过；
- `status:'skipped'` → 仅非无头底座，T-165 是 `qoder-cli`。

剩下的唯一分支是 `status:'ok'`——**这个分支在代码里什么都不做**（既不入账也不记审计）。它的来源
只有 `probeOutcomeFromResult(judgeHeadlessResultTail(...))`，即**探针自己从终端尾部解析出了完整的
result 行**（`orca-runner.mjs:1338`）。收口时刻 04:34:47.616 距 done 事件仅约 0.6s，说明它在第一轮
尝试（`RESULT_PROBE_ATTEMPT_TIMES_MS = [0,1500,3000,5000]` 的第 0 档）就命中了 complete——
终端里那一刻明明有这条 result 行，只是它没进库。

### 1.3 为什么 D24 的收口前补读没接住

同一块代码在探针**之前**已经调过 `scheduler.ingestTaskEvents(taskId)`（`fleet-scheduler.mjs:733`），
它走的是 `runner.pollTaskEvents` → `parseHeadlessTerminalLines(lines, state)`（带 `state.pending` /
`state.seen` 的解析器），而探针走的是 `judgeHeadlessResultTail(lines)`（只看尾部的无状态判定）。
**同一个终端尾部，两套解析器读出的结论可以不一样**——本单不修这个差异（那是第 2 轮的事），
但要求修完之后这种差异在库里必然留下痕迹：凡是「探针读到了 result 而时间线没有」，要么入账，
要么审计点名，不许静默。

### 1.4 影响面

- 该回合的 `runs.turns/tokens/charged_*` 与 `tasks.turns_total/tokens_total` 永远为 null；
- **D17 回合上限护栏对该回合失去事实源**（判据读的是入账回合数），成本看板与 `fleet.why` 的收口
  证据同样缺一行；
- 续跑判据 `captureHeadlessSessionId` 只在 result 入账时补锚点，丢一行就少一次锚点收敛机会。

非目标：不改状态机语义（`agent_done` 该怎么迁还怎么迁）、不改超时/自动续跑/D16 latch/D84 锚点
判据、不新建第二套记账通道、不动 `dedup_key` 构成、不动面板与协议面（仍 **16 请求 + 1 事件**）、
不改历史行。

## 2. 口径

### 2.1 探针读到的 result 必须入账（主修）

探针从**终端尾部**（不是从 store）拿到 result 行时，在状态迁移之前，把这一行按**既有唯一入账通道**
补进时间线：

- 复用调度器的入账逻辑（`appendEvent(taskId,'headless_result',resultRow,{runId,source:'agent',dedupKey})`
  → `creditRunUsage` → `captureHeadlessSessionId`），顺序、字段裁剪、`resultRow` 形状必须与
  `fleet-scheduler.mjs:804-858` 一字不差地同源——**不许在 `main.mjs` 里另写一套记账**（D83 的
  「先落事件后记账 + 本轮高水位」是唯一的账本口径）。落地方式自选：给调度器端口加一个
  `ingestHeadlessResult(taskId, resultEvent)` 之类的单事件入口，让 `main` 经 `schedulerRef` 调它。
- 幂等：补记之后同一行再被 tick 的 `pollEvents` 读到，必须撞 `dedup_key` 而不重复入账（这是 D83
  既有保证，本单只要求**不破**它，用例要钉）。
- 补记只补数据，**不反向改路由**：探针判 `ok` 仍按 done 收口，判 `error` 仍按现有 error 分支走
  （error 分支已经带 `signal:'result_line'` 的取证进迁移 detail，本单不重复写第二次）。
- 调度器端口缺失/入账抛错 → 退回「只记审计不改收口」，绝不让补记把任务卡住（与 D24 补读同口径）。

### 2.2 收口无 result 必留一条审计（可见性，兜住 2.1 覆盖不到的分支）

**不变量**：无头任务的某一回合收口（迁移到 wait_review / failed）时，若本回合时间线里没有
`headless_result`，库里必须留下一条且**只一条**可查的缺口审计。它要盖住 2.1 管不到的所有形状：

- 探针 `failed`（终端已关 / 读超时 / 无 paneKey / 无 launched / 无 result 行）；
- 探针因 `task?.status !== 'running'` **根本没跑**（任务被别处迁走，`main.mjs:1906` 那个闸门）；
- 探针 `skipped`（非无头底座）**不记**——它不该有 result 行，记了就是刷屏；
- 探针跑了但异常（`await` 抛出）——这一条现在会把整个 handler 带崩，要求把探针调用包进
  try/catch，异常按 `probe:'threw'` 记缺口后照常收口。

形状（kind 自定，建议 `agent_event.headless_result_gap`，与既有 `result_probe_failed` **并存**：
前者答「这一回合没账」，后者答「探针为什么没读到」）：

```ts
{ taskId, roundId: string | null, probe: 'ok'|'error'|'failed'|'skipped'|'not_run'|'threw',
  reason: string | null, deduped: boolean, paneKey: string | null,
  statusBeforeSettle: string | null, to: string }   // to = 本次迁移目标态
```

- 去重键 `taskId + roundId`（`roundId` 取本回合 `launched.runId`，与探针的 `roundToken` 同口径）；
  同回合第二个 done 命中探针去重缓存时**不许**再刷一条。进程内 Set 即可，但要把「worker 重启后
  同回合再收口」的行为写进注释，别假装它是持久幂等。
- 只写审计，**不写 `tasks` / `runs`**，不进 snapshot，不改 `transition` 的 detail。
- 记账类字段（turns/tokens）不许塞进审计正文——`result_probe_failed` 现在只带 reason/paneKey，
  缺口审计也只做点名，取证字段照 `resultLineForensics` 的白名单走（不写整行 JSON）。

### 2.3 台账与文档

- 本 PRD 落 `plugins/fleet-console/docs/`，第 1 轮合入后由评审侧回填（提交表 + 验收实测 + 派发记录）。
- `docs/live-completeness-audit.md` / `docs/milestone-coverage.md` 里「合并后 `result_probe_failed`
  0 条」那句是**按探针失败口径**说的，T-165 证明「0 条」不等于「0 丢失」。这两处各加一行订正：
  静默缺口由本单收口，引用时要点名口径。不改历史结论正文。

## 3. 验收

- 单测从插件目录跑：`cd plugins/fleet-console && node ../../node_modules/vitest/vitest.mjs run`，
  全绿（基线 48 文件 / 2048 用例）。必须新增覆盖：
  - 探针从尾部读到 complete result 且 store 无该回合 result → 落了**恰好一条** `headless_result`
    事件（runId = 本回合）、`creditRunUsage` 收到 `{turns,tokens}`、状态迁移仍为 `agent_done`；
  - 同一 result 行随后再被 ingest 一次 → 撞 dedupKey，不重复入账、不重复记审计；
  - 探针 `failed` → 一条缺口审计（`probe:'failed'` + reason）；同回合再来一个 done（去重命中）→
    仍只有**一条**；
  - 任务已非 `running`（探针块被闸门跳过）→ 仍有一条缺口审计，迁移结果与改动前逐字一致；
  - 探针调用抛异常 → 不崩、记 `probe:'threw'`、照常收口；
  - 非无头底座（`agentKind:'claude-code'`）→ 既不入账也不记缺口审计；
  - 探针 `error` → 现有 error 路由与 `signal:'result_line'` detail 不变（且**不得**因为 2.1 的补记
    多出一条 result 事件）。
  - 既有用例中凡是断言「探针 ok 时什么都不发生」的，按新口径改正向断言并在提交说明里点名改了哪条。
- lint 从仓库根跑：`node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console`，
  保持 **0 error**（基线 2 warning 是既有 `fleet-hooks.mjs` ↔ `orca-runner.mjs` import cycle，不许动）。
- 协议面仍是 16 请求 + 1 事件；`git diff <base>...HEAD -- plugins/fleet-console/editor/` 应为空
  （本单纯 worker 侧，面板不动）。
- 提交纪律：分段提交、禁 `git add -A`、不改 git config、不 push、不 `--no-verify`。

## 4. 派发拆单（一轮）

改点集中在 `worker/main.mjs` + `worker/scheduler/fleet-scheduler.mjs`（+ 必要的端口类型与 JSDoc），
同一层、同一批用例，不拆轮。第 2 轮（**本单不做、不许顺手做**）：`pollTaskEvents` 与
`judgeHeadlessResultTail` 两套尾部解析器的差异收敛、`result_line_partial` 的二次读窗——等第 1 轮的
真机缺口审计攒出样本再定，别凭猜改收口。

派发口径：`qoder-cli`、`model=Efficient`、`timeoutSec=1800`、`maxTurns` 走 D17 默认档，
`base` 显式钉当前主线 tip。

## 5. 风险

- **入账通道被走两遍**：2.1 的补记和 tick 的 ingest 都碰同一行。防线是 D83 的 `dedup_key` 唯一索引 +
  `creditRunUsage` 本轮高水位；用例必须真跑一次「补记后再 ingest 同一行」，不许只靠代码审读。
- **审计刷屏**：同回合多个 done、续跑换终端都会放大。去重键必须含 `roundId`，不能只按 taskId。
- **非 running 分支的兜底**：这条最容易写成「每 tick 巡检」，那会把历史任务也扫进来刷屏。要求挂在
  收口那一刻（迁移落地处），不做周期巡检。
- 旧账不回溯：T-165 这类已收口的 null 用量**不在本单修复范围**（终端早关了，读不回来）。要回补只能
  靠 qodercli 转录日志另开单。

## 6. 第 1 轮落地回填（评审侧）

| 提交       | 内容                                                                                                                          |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `2b170a8f` | 实现：`ingestHeadlessResult` 端口 + `probeOutcomeFromResult` 带 `from` + `agent_event.headless_result_gap` + 探针 try/catch（`main.mjs` +218/−39 段内、`fleet-scheduler.mjs` +26） |
| `c58f788d` | 测试：`main-wiring.test.mjs` 七条 + 一条既有用例改口径；`headless-idempotence.test.mjs` 真 sqlite 补记回流一条（+301）        |
| `4239b38f` | 台账：§2.3 两处「合并后 0 条」口径订正（`live-completeness-audit.md` +8 / `milestone-coverage.md` +1）                          |
| `4edccb53` | 评审侧合入主线（`--no-ff`）                                                                                                     |

- 验收实测：工作树 `4239b38f` 与合入后主线 tip `4edccb53` 各跑一遍——插件目录 vitest **48 文件 / 2056 用例全绿**
  （基线 2048 → +8）；仓库根执法 oxlint **0 error / 2 warning**（既有 `fleet-hooks.mjs` ↔ `orca-runner.mjs`
  import cycle，未动）；`git diff 871ef6db...4239b38f -- plugins/fleet-console/editor/` 为 **0 行**；
  协议面仍 **16 请求 + 1 事件**（本次 6 个改动文件不含任何协议/面板文件）；`dedup_key` 构成未动。
- §5 的「入账通道被走两遍」按 PRD 要求真跑了一次，不是代码审读：`headless-idempotence.test.mjs` 用真
  sqlite，补记成功后换一个新 runner（内存去重归零）再 `ingestTaskEvents` 同一行 → result 仍 1 行、
  用量仍 40/1500、`launched` 仍 1 条且锚点就地补上，`countEventDuplicates` 为 0；且断言补记本身
  `settle:false` 不迁移状态。
- 派发记录：T-166，`qoder-cli`，`model=Efficient`，`timeoutSec=1800`，`maxTurns` 走 D17 默认档（200），
  base 显式钉 `871ef6db`；05:18:34 评审侧 approve 放行 → 05:35:42 收口 `wait_review`，**130 回合正常入账**
  （该回合走的正是 tick 的 result 通道：`transition.detail.payload.source='headless_result'`）→
  05:39:17 approve → `done`，`pr.skipped`（项目 `741081f7` 不在 fork+PR 映射）。
- 真机读数（合入后 worker 于 05:39:35 冷启动，pid 101600）：`agent_event.headless_result_gap` 生产库
  当前 **0 条**，`result_probe_failed` 也无新增——合入后还没有无头回合踩到缺口，这**不能**当「修好了」的
  证据，只能说新审计面没在正常路径上刷屏。真机首条缺口样本要等自然发生，第 2 轮的解析器收敛正是要这类样本。

### 6.1 §1.3 口径订正（写给自己的）

§1.3 说「两套解析器」不准确：`extractLastHeadlessResult` 与 `pollTaskEvents` 都调
`parseHeadlessTerminalLines`，真正的差别是**前者用一次性 state（无 `pending`/`seen` 延续）只看尾部、
后者带跨轮持久状态并过 D84 锚点闸门**。第 2 轮要收敛的是这两处入参差异，不是两份解析逻辑。本条不改
§1.3 正文（它记的是当时的推理过程），以这里为准。

### 6.2 评审侧残余（本单不做，第 2 轮候选）

1. **`store.getTask` 抛错那一档没盖住**：`task === null` 时 `isHeadlessAgentKind(task?.agentKind)` 为假，
   于是既不补记也不记缺口——这是 §2.2 不变量目前唯一没盖住的形状。根因是 `launched` 事件 payload 的
   契约（`{runId, paneKey, sessionId?, worktreeReused?, baseSource…}`）里**没有 agentKind**，时间线推不出
   底座。要么给 `launched` 补一个 agentKind（写路径变更，要单独评估老库兼容），要么在有 `paneKey` 且
   时间线可读时按 `probe:'unknown_kind'` 点名。真机影响面小（getTask 抛错罕见），故不在本轮补。
2. **宿主直接判错的分支（D37：`state=error` / `outcome=failure`）** 不走新审计，靠迁移 detail 里的
   `signal:'result_line'` / `signal:'no_result_line'` 点名——那不是静默丢失，口径可接受，此处记一笔免得
   第 2 轮误以为漏写。
3. **非 done 事件的收口**（超时、D17 护栏、抢救）不在本单触发面内：§5 明确禁止周期巡检，那类回合的
   「没账」仍由既有 `agent_event.timeout` / needs_you 审计说话。
