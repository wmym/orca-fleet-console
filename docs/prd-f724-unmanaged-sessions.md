# F-724 · 未纳管的宿主活跃会话上树（只读）

状态：两轮全部落地并合入 `feat/fleet-console`（2026-12-13），工作树已回收；真机 `--act` 取证仍待窗口状态放行。

## 1. 立项

用户原话：

> 左边明明有活跃的会话，为啥树形里看不到

取证结论（2026-12-13，只读查 `fleet.db` 与源码）：

1. 树形的数据源是 `fleet.snapshot` → `projectTree`（`editor/board.tsx:4327`），快照行全部来自插件自己的
   `tasks` 表。observer 里的 `agents.list` 只用来给**舰队已知在跑的任务**做对账收口
   （`worker/observer/agent-reconcile.mjs`），从不据宿主 agent 造行。
2. 库里 163 条任务全是终态（`done` 103 / `failed` 60），`runs` 里 `finished_at is null` 的行数为 0，
   最后一次写库 `2026-12-11T03:51:04Z`；`done` 默认还不上图（`tree-show-done`）。
3. 宿主会话与舰队任务之间**没有任何读通道**：UI 侧唯一与 session 有关的是抽屉「轮次」区的
   `sessionId` 锚点（`TaskEventView.sessionId`，只从 `kind='launched'` 投影）。

目标：树形顶部多一条**只读**的「未纳管会话」带，把宿主侧仍在跑、且舰队没有任何任务锚点对应的会话摆出来，
让「左边有、树里没有」这件事在控制台里自证。

非目标：不建单、不派发、不接管、不改任何写路径；不动泳道视图；不做会话详情与历史；不新增协议请求。

## 2. 口径

### 2.1 数据通道

- 唯一通道：host call `agent.listSessions`（host API ≥1.9 / capability `history:read` / worker-only）。
  本仓 wrapper 已接好（`worker/host/orca-host.mjs` 的 `host.agent.listSessions`），用量核算
  （`worker/host/usage.mjs`）已在用，本单只加**展示读数**，不碰计量。
- 入参 `{ limit }`（1..200，缺省 50）。它**只列本机 local 宿主**的会话：SSH / WSL / paired `runtime:`
  宿主的 workspace 永不匹配（`workspaceId` 为 null）。这条限制必须体现在文案或 title 里，
  不许让用户以为「全机只有这几个」。
- 能力门：`host.has('agent.listSessions') === false`（旧宿主 / manifest 未声明 capability）→ **不调**，
  字段整体缺省。
- 读失败（抛错 / 超时 / 形状不对）→ 字段整体缺省 + 一条审计（kind 自定，例如
  `observer.host_sessions_unavailable`），**绝不虚报空数组**。

### 2.2 判重（什么叫「未纳管」）

- 已纳管集合 = store 里所有 `kind='launched'` 事件 payload 的 `sessionId`，与 observer 的
  `eventSessionId` 同一口径：过 D84 闸门，`sessionLost === true` 一律落 null；null / 空串不算锚点。
- 未纳管 = `running === true` **且** `sessionId` 不在已纳管集合里的会话。
- 只按 `sessionId` 精确匹配，不做标题 / 分支模糊匹配——宁可多显示一条，也不要把别的会话吞掉。

### 2.3 快照字段（纯增量）

```ts
hostSessions?: {
  items: {
    sessionId: string
    agent: string | null
    title: string | null
    branch: string | null
    updatedAt: string | null
  }[]
  truncated: boolean
}
```

- **存在** = 读到了；`items: []` = 确实没有未纳管会话；**整体缺省** = 没读到（无能力 / 读失败）。
  三种形状不许混用（同 D39 脏读数、`eventDup` / `hostIssue` / `starvation` 的先例）。
- 上限 20 条（按 `updatedAt` 倒序），超出置 `truncated: true`；字段体积必须远小于 `fitPost` 的 256KiB 预算。
- 不进 `tasks`，不参与 `projectTree` 的父子 / 依赖投影，不占并发名额，不影响任何 lane 计数。
- 协议面不变：仍是 **16 请求 + 1 事件**。

### 2.4 面板（第 2 轮，本单不做）

- 只在树形视图加；泳道视图不动。位置：树形画布**上方**一条带（挂 `.tree-canvas-wrap` 第一格，
  **不叠在舞台上**——叠着会盖住 `fitView` 摆好的根节点，见 §8 的评审侧修正）；带标题「宿主活跃会话 N ·
  仅本机 local 宿主 · 只读」，内部分两组：「未纳管会话 a」/「舰队已派发（无会话锚点）b」。每行
  `title`（空则「（无标题会话）」）+ `agent` + `branch`，完整 `sessionId` 只放 title 属性里
  （与抽屉锚点同一保密口径）。
- 只读：行不可点、不建单、不派发、不改状态；最多允许复制 `sessionId`。
- 配色全部走 `.tree-stage` 的 `--tree-*` 中性 token 层（`var(--orca-<token>, <dark fallback>)`），
  **不得新增任何裸 hex**——F-722 的守卫用例会抓裸 hex，非 `STATUS_COLORS` 的会红。
- 脚注 `tree-summary` 扩成「命中 X / 共 Y 条 · 上下文 Z 条 · 依赖边 N 条 · 未纳管 a 个会话」，
  有「舰队已派发」那组时再接「· 舰队已派发无锚点 b 个」（b = 0 时不加后段）；`hostSessions` 缺省时
  **不加这一段**（不许显示「未纳管 0」冒充读到了）。脚注与带必须**同一分组口径**：把已派发的算进
  「未纳管」就是 §7 第 1 条禁止的误伤。
- 新代码放独立模块（如 `editor/board-host-sessions.ts`），不要继续堆进 `board.tsx`。

## 3. 验收

- 单测必须从插件目录跑：`cd plugins/fleet-console && node ../../node_modules/vitest/vitest.mjs run`，
  全绿，且新增用例覆盖：
  - 无能力 → 字段缺省；读失败 → 字段缺省 + 审计；读到但没有未纳管 → `items: []`
  - `running: false` 被过滤；已纳管（launched 里有同 `sessionId`）被过滤；`sessionLost: true` 的锚点不算已纳管
  - 超过 20 条截断并置 `truncated`
  - 第 2 轮另加：字段缺省时既不带也不加脚注段；`items: []` 不出带但脚注显示「未纳管 0」；有项时行数与文案正确；
    F-722 配色守卫仍绿
- lint 从仓库根跑：`node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console`，
  保持 **0 error**（基线 2 warning 是既有的 `fleet-hooks.mjs` ↔ `orca-runner.mjs` import cycle，不许动）。
- 协议面仍是 16 请求 + 1 事件。
- 提交纪律：分段提交、禁 `git add -A`、不改 git config、不 push、不 `--no-verify`。

## 4. 派发拆单（两轮，不走 dependsOn）

每个任务的工作树各自从项目主线 fork（`forkBaseParam`：显式 base 透传，缺省钉
`resolveProjectMainline` 解析出的主 worktree tip），**上游任务的分支不会进下游的树**。所以跨层
`dependsOn` 会让下游对着不存在的字段写代码，本单按两轮派：

| 轮次 | 范围                                              | 派发前提                       |
| ---- | ------------------------------------------------- | ------------------------------ |
| 1    | worker 数据面 + 快照字段 + worker 单测            | 本 PRD 已提交进主线            |
| 2    | 面板带 + 脚注 + 面板单测                          | 第 1 轮审完并合入主线后再派    |

## 5. 风险

- 旧宿主（<1.9）看不到这条带：可接受，字段缺省即「没读到」，**不许**退化成「没有未纳管会话」。
- 远端宿主的会话永远不出现在这条带里：文案不能暗示「全机」。
- 快照体积：20 条上限 + `truncated` 标记是硬要求，不许把 `fitPost` 的 256KiB 预算吃掉。

## 6. 第 1 轮落地回填（评审侧）

| 提交       | 内容                                                                                     |
| ---------- | ---------------------------------------------------------------------------------------- |
| `27bc4a10` | 实现：`worker/observer/host-sessions.mjs`（纯投影）+ `observer.mjs` 接线 + 协议 JSDoc      |
| `9f827815` | 测试：`observer.test.mjs` +163 行，六条口径用例（无能力 / 读失败 / 形状不对 / 空 / 判重 / 截断） |
| `17330015` | 评审侧合入主线（`--no-ff`）                                                                |

- 验收实测：插件目录 vitest **47 文件 / 2035 用例全绿**（基线 2029 → +6）；仓库根执法 oxlint
  **0 error / 2 warning**（既有 import cycle，未动）；协议请求面映射计数与基线一致，未新增请求面。
- 派发记录：T-164，`qoder-cli`，`model=Efficient`，`timeoutSec=1800`，`maxTurns=200`（D17 默认档），
  base 显式钉 `a7909a33`；`pending_approval` → 评审侧 approve 放行；62 回合收口，2 提交 / 4 文件 / +360 −3。

## 7. 真机取证与两条口径修正（第 2 轮必须处理）

第 1 轮合入、worker 冷启动后读 live snapshot：`hostSessions` **确实出现**（宿主支持
`agent.listSessions`），读到 2 条：

| sessionId  | agent | branch                   | updatedAt             |
| ---------- | ----- | ------------------------ | --------------------- |
| `bf9c948d` | qoder | `fleet-agent/agent-T-2-2` | 2026-12-07T15:41:34Z  |
| `6164faaa` | qoder | `fleet-agent/agent-T-2`   | 2026-12-07T15:11:53Z  |

两条都暴露了口径问题，**第 2 轮只改面板呈现，不改 worker 判重**：

1. **「未纳管」这个标签会误伤舰队自己派发的会话。** 这两条的分支是舰队早波次派发的工作树，它们没被判重
   是因为那两条 `launched` 事件**没有 sessionId 锚点**（生产库 346 条 launched 里 151 条如此，
   「没有锚点」是常态）。§2.2 的判重口径不变（只按 sessionId 精确匹配），但**面板不许把它们标成
   「未纳管」**：按 `branch` 前缀 `fleet-agent/` 在**面板侧**分组——命中的是「舰队已派发（无会话锚点）」，
   未命中才是「未纳管会话」。**不吞行**（宁可多显示，不静默丢弃），只改标签与分组。
2. **宿主的 `running` 会长期挂着。** 两条的 `updatedAt` 停在 6 天前，宿主仍报 `running: true`。所以带里
   必须显示 `updatedAt`，并对明显陈旧的行给出可见标记；**不许**据此过滤或改判重——那是宿主状态，不是我们的判据。

第 2 轮验收在 §3 的面板条目之外加这两条：分组标签正确（`fleet-agent/` 前缀归「已派发无锚点」）、
   不吞行、陈旧行有可见标记且仍显示。

## 8. 第 2 轮落地回填（评审侧）

| 提交       | 内容                                                                                          |
| ---------- | --------------------------------------------------------------------------------------------- |
| `bfb207f4` | 面板带本体 `editor/board-host-sessions.ts`（+238）+ 样式（+109）+ 类型（+13）+ 挂载（+7）+ `protocol.d.ts`（+23） |
| `e73f39d6` | `tree-summary` 脚注三态（`board.tsx` +3）                                                       |
| `fc1476a2` | 面板带 12 条口径用例（`board-host-sessions.test.tsx` +313）                                      |
| `e6d76e7b` | 评审侧合入主线（`--no-ff`）                                                                     |
| `20de0561` | 评审侧修正：脚注按分组念（§7 第 1 条的误伤）                                                     |
| `a75d073f` | 评审侧修正：带挂到画布外面，不叠在舞台上                                                        |
| `83b5eed4` | harness 夹具 + `tree-sessions-{dark,light}-1425.png` 取证帧                                    |

- 验收实测：插件目录 vitest **48 文件 / 2048 用例全绿**（基线 2035 → +13：第 2 轮 12 条 + 带位置 1 条）；
  仓库根执法 oxlint **0 error / 2 warning**（既有 `fleet-hooks.mjs` ↔ `orca-runner.mjs` import cycle，未动）；
  `git diff 5ff124c1...HEAD -- plugins/fleet-console/worker/` 为空（第 2 轮不碰 worker）；协议面仍是
  **16 请求 + 1 事件**（`protocol.d.ts` 只加类型，没加请求面）。
- 派发记录：T-165，`qoder-cli`，`model=Efficient`，`timeoutSec=1800`，`maxTurns=200`（D17 默认档，
  `maxTurnsSource=default`），base 显式钉 `5ff124c1`；`pending_approval` → 评审侧 approve 放行 →
  04:25:03 起跑 / 04:34:47 收口，3 提交 / 7 文件 / +706；`wait_review` → approve → `done`，
  `pr.skipped`（项目 `741081f7` 不在 fork+PR 映射）；回收 `recycled_dir_pending`（Windows 目录被占），
  worktree 注册与分支已删，残留空目录人工 `rmdir` 清掉。
- 两条评审侧修正（都不改判重、不吞行）：
  1. **脚注口径**：交付版脚注按 `items` 总数念「未纳管 N」，真机那两条（都是 `fleet-agent/` 分支）会被念成
     「未纳管 2」——正是 §7 第 1 条禁止的误伤。改成与带同一分组口径：「未纳管 a 个会话 · 舰队已派发无锚点 b 个」，
     b = 0 时不加后段（`items: []` 仍是「未纳管 0 个会话」）。
  2. **带的位置**：交付版把带绝对定位叠在 `.tree-stage` 顶部，1425 宽取证帧里 `fitView` 摆好的根节点整块被盖住。
     改成挂 `.tree-canvas-wrap` 第一格（wrap 转 flex 列），无带时 `:empty` 收起——画布让出高度，不被盖住。
- 取证帧：`acceptance/audit-harness/tree-sessions-dark-1425.png` / `tree-sessions-light-1425.png`
  （1425×763；夹具照抄 §7 的真机读数，另加一条 `feat/fleet-console` 新鲜行）。两帧都核到分组标签、
  陈旧标记、复制钮与脚注口径，明暗两套无裸 hex（F-722 配色守卫用例仍绿）。
- 遗留观察（不在本单范围，记一笔）：T-165 的 `runs.turns/tokens` 为 null（`exit_reason=agent_done`），
  而 T-164 记到 62 回合；同批审计里有 `session.displaced`（锚点会话 `fb611ad6…` 被 `14386517…` 顶掉）与
  两次 `agent_event.done_ignored`（`no_working_seen`）。用量是否因会话顶替而丢账，要另开一条查。
  → **已另开并闭合**：F-725（`docs/prd-f725-headless-result-gap.md`），根因不是会话顶替，是收口探针
  `status:'ok'` 分支丢弃了从终端尾部读到的 result 行；第 1 轮已合入 `4edccb53`。
- 取证方法记一笔（免得下轮重踩）：`orca plugin shot --editor` **不带 `--act`** 时拍到的板子可能是
  **快照还没回填的空板**（实测：`0 tasks / 0 projects`，而同一时刻 live `fleet.snapshot` 有 166 任务 /
  3 项目）。这种帧不能当 F-724 的真机证据，本单的两条真机 `hostSessions` 读数仍以 live snapshot 查询为准、
  呈现证据以 harness 取证帧为准；真机窗口帧仍等 `--act` 的窗口隐藏前置放行。

