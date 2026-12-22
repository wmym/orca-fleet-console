# 回归归档（fleet-console）

> 用途：把「哪个波次、验的是什么、证据在哪张图、由哪条测试守住」一次说清，避免回归时靠记忆。
> 口径基线：commit `03427753`（波次 2 整合），运行环境 Windows 11 本机宿主 + orca 1.4.295。
> 本文数字是**自己跑出来的**，不是抄波次报告；复现命令与逐套件计数见 §1。

---

## 1. 测试基线与逐套件计数

复现：

```bash
cd plugins/fleet-console && pnpm exec vitest run --reporter=verbose
```

本次采集结果（2026-12-08，代码在 `ec5685d9`，F-406 audit 读通道 + push 不跳钩子收尾；文档收尾后重跑一次仍 520 全绿）：

```
Test Files  20 passed (20)
     Tests  520 passed (520)
  Duration  3.12s
```

`vitest.config.ts` 口径：`environment: 'node'`，include `worker/**`、`editor/**`、`shared/**` 的
`*.test.{mjs,ts,tsx}`，`orca` 模块 alias 到 `testing/orca-stub.tsx`（真机 frame/worker API 的替身）。

| 套件（相对 `plugins/fleet-console/`）       | 计数    | 主题                                                                                                                                                                                                                                                                  | 守住的需求                                                                  |
| ------------------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `editor/board.test.tsx`                     | 61      | 看板 UI 全量 DOM 断言：lane 分组、名额、unseen/markSeen、过滤 chips、搜索、新建任务模态、卡片快捷动作、详情抽屉（事件流/diff 分页/why/回收区/聚焦终端/操作按钮）、三方 `RECYCLABLE_STATUSES` 对拍、推送与防抖与 dispose、真机入口约束                                 | F-101、F-402、F-405、F-501、F-502、F-503、F-508、F-509、F-602               |
| `worker/scheduler/fleet-scheduler.test.mjs` | 51      | 并发上限与认领、超时护栏 + 自动续跑一次、连续 3 败熔断、无头事件回流与 usage、agent 状态映射、驳回带答复复用、launch 失败收口、定时器生命周期                                                                                                                         | F-102、F-104、F-105、F-203、F-301、F-303、F-306、F-404、F-603               |
| `worker/host/task-actions.test.mjs`         | 51      | `fleet.createTask` 入参校验与幂等与拆单、`fleet.action` 八个动作的状态语义、approve 的 fork+PR 伴生通道（含 projectId 是宿主 UUID 时按项目名回落命中映射）、终态 `recycle_hint` 事件                                                                                  | F-101、F-102、F-103、F-106、F-403、F-404、F-405、F-406、F-503               |
| `worker/observer/main-wiring.test.mjs`      | 39      | worker 接线：请求面注册、DB 路径解析、内存兜底 store 契约（usage 增量累加、依赖门控）、sessionId 捕获、diff/why/focus 接线、why 并入审计层（`listAudits` 实收 `{ taskId }`、内存兜底 store 同口径过滤）、护栏钩子注册                                                 | F-106、F-206、F-302、F-304、F-305、F-401、F-402、F-406、F-503、F-602、F-603 |
| `worker/store/fleet-store.test.mjs`         | 51      | 迁移与 schema（v2/v3/v4）、createTask/幂等键与拆单、状态机迁移、`claimNextQueued` 认领与依赖门控、用量与续跑计数、events/interventions/audit、runs 自动开闭与差值记账、`listAudits` 有界读通道（taskId 过滤 + `json_valid` 兜脏行 + limit 默认 200/上限 1000）、close | F-103、F-105、F-106、F-301、F-303、F-406、F-603                             |
| `editor/board-projection.test.ts`           | 33      | 投影纯函数：分组与计数、多选 lane 过滤、搜索、空快照与异常输入、globalCap 名额口径、时长格式化、依赖呈现                                                                                                                                                              | F-106、F-501、F-504（口径复用）、F-502                                      |
| `worker/host/orca-runner.test.mjs`          | 34      | 底座 A launch/resume/cancel（含 workspace.list 回查 branch/path）、底座 B 无头派发、stream-json 防御解析纯函数、`pollEvents` 跨 poll 状态保持                                                                                                                         | F-201、F-202、F-203、F-204、F-206                                           |
| `worker/hooks/fleet-hooks.test.mjs`         | 27      | 真实 hook 事件名与导出面、禁用模式纯函数（force push / reset --hard 与不误伤）、`workspace.create.before` 分支/base 规范化、`agent.tool.before` 工具拒绝与 TUI 回合上限                                                                                               | F-302、F-304、F-305                                                         |
| `worker/observer/observer.test.mjs`         | 26      | 快照合成：TaskView 字段/lane、events 时间线、paneKey 投影、review/diffStat、globalCap、revision 单调、256KiB 裁剪、限速与全量补发、轮询合成 projects、外部事件、构造校验                                                                                              | F-204、F-501、F-502、F-601                                                  |
| `src/mini-projection.test.mjs`              | 25      | 迷你面板投影：计数、名额、行裁剪、待回收提示（`RECYCLABLE_STATUSES` 口径）、徽标与空态                                                                                                                                                                                | F-504、F-405                                                                |
| `worker/host/orca-host.test.mjs`            | 20      | host 窄接口透传（含 `agent.listSessions`）、`host.has` feature 探测降级、错误包装（code/retryable）、健壮性                                                                                                                                                           | F-202、F-203、F-204、F-303                                                  |
| `worker/host/git-diff.test.mjs`             | 16      | diff 正常路径、入参校验（不触碰 git）、失败绝不抛错、分页与页数/字节防御上限、构造校验                                                                                                                                                                                | F-401、F-402                                                                |
| `worker/host/usage.test.mjs`                | 15      | TUI usage 差分水位线：重复观测不重复入账、缩水不记负数、workspace→session 聚合、宿主不支持时的口径                                                                                                                                                                    | F-303                                                                       |
| `shared/fleet-split-deps.test.mjs`          | 13      | 拆单依赖纯函数：`normalizeDependsOn`、`dependencyGate`、环检测、状态机表与 lane 映射                                                                                                                                                                                  | F-106                                                                       |
| `src/panel-mini.test.tsx`                   | 12      | 右栏迷你面板真数据渲染：徽标、名额、任务行、待回收提示、需你处理排序                                                                                                                                                                                                  | F-504、F-405                                                                |
| `worker/surface/commands.test.mjs`          | 12      | 命令面 handler：openBoard 参数与 storage 覆盖、newTask、cleanup 单任务/汇总、showRunning/showAttention、注册失败降级                                                                                                                                                  | F-405、F-506                                                                |
| `worker/github/pr.mjs → pr.test.mjs`        | 12      | PR 成功路径（位置参数 URL + 凭据只走 env）、失败路径（422/500 带上下文且消息不含 token）、元数据构造（标题 ≤70、issue 引用、fork 全名与 head 记法）、push 不跳钩子（argv 无 `--no-verify`/`--no-gpg-sign`）                                                           | F-403、安全约束（脱敏、尊重 pre-push）                                      |
| `worker/surface/status-bar.test.mjs`        | 9       | 状态栏同步：节流去重（patch 相同不重发）、名额与告警文案、宿主不支持时静默                                                                                                                                                                                            | F-505                                                                       |
| `worker/surface/notifications.test.mjs`     | 8       | 三类通知去重（needs_you / 待审 / 失败）、重复快照不再发                                                                                                                                                                                                               | F-507                                                                       |
| `worker/surface/main-surface.test.mjs`      | 5       | 展示面真装配：activate 首帧重放、通知驱动、`fleet.command` 请求面复用 commands.mjs、宿主缺 API 时降级不影响 activate                                                                                                                                                  | F-505、F-506、F-507                                                         |
| **合计**                                    | **520** | 20 文件全绿，0 失败 0 跳过                                                                                                                                                                                                                                            | —                                                                           |

波次对照（同一命令的历史基线，波次 2/4 数字为本文实测）：

| 时点                               | 套件 | 测试                            |
| ---------------------------------- | ---- | ------------------------------- |
| 波次 1 之前（M1 收尾）             | 9    | 170                             |
| 波次 1 整合（`9cb636c4`）          | 10   | 219                             |
| 波次 2 整合（`03427753`）          | 12   | 315                             |
| 波次 3 整合（`cb8d9eb6`）          | 15   | 400                             |
| 波次 4 收尾（`cdc45184`）          | 20   | 507                             |
| F-303 run 记账（`05bb850a`）       | 20   | 515                             |
| F-406 audit 读通道（`50f0a89b`）   | 20   | 519                             |
| push 不跳钩子（`ec5685d9`）        | 20   | **520（本文实测）**             |
| 文档收尾（`106511e0` + §2.7 这轮） | 20   | 520（无代码改动，只补真机记录） |

> **口径提醒**：数字每次都在本地重跑采集，别抄波次交接报告。`03427753` 之后 F-106 数据面
> （`63c6e3e8`）给 store 加了拆单四组，波次 3 加了 mini/surface，波次 4 加了抽屉回收区与
> PR 映射回落，`05bb850a` 给 runs 表接上自动开闭（+8 条，全在 store 套件）——上表是当前 HEAD 的实测计数。

---

## 2. 截图与证据清单

`acceptance/` 下所有文件都是在 `03427753` 进入 git 的（`git log --diff-filter=A` 逐条核过），
但**内容时点跨三个波次**：文件 mtime 从 12-07 21:51（M0/M1 真机首图）到 12-08 08:22（波次 2 收尾）。
下表「波次」列按内容时点标注，不按提交时点。

### 2.1 真机 `orca plugin shot` 出图（`acceptance/`）

| 文件                         | 尺寸      | 波次/时点                          | 主题                               | 读图所见验证点                                                                                                                                                                                                                                                                       | 对应测试/说明                                                                                                                                                                  |
| ---------------------------- | --------- | ---------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `shot-editor.png`            | 2038×1060 | M0→M1 修复前                       | 看板在真机 editor frame 里整页空白 | 纯白页，无顶栏无泳道——bare import / 无挂载逻辑的失败态留证                                                                                                                                                                                                                           | 修复由 `6ef35b96`（零 bare import + 自挂载 + full-height）；回归点见 `board.test.tsx`「真机入口约束」（mount 即 `orca.document.get()`）与全部 DOM 断言                         |
| `shot-editor2.png`           | 2038×1060 | M0→M1 中间态                       | 部分渲染                           | 顶栏（`运行中 0 / 全局 6`、chips、搜索、新建任务）已出，「还没有任务」贴在顶部，泳道区高度塌陷                                                                                                                                                                                       | 同上的 full-height 约束；无独立自动化测试，属真机留证                                                                                                                          |
| `shot-editor3.png`           | 2038×1060 | M1 修复后（light）                 | 空态看板                           | 顶栏 + 满高空态居中「还没有任务」                                                                                                                                                                                                                                                    | `board.test.tsx` lane 渲染 / 空快照兜底                                                                                                                                        |
| `shot-editor-dark.png`       | 2038×1060 | M1 修复后（dark）                  | 空态看板（暗主题）                 | 同上，暗色下背景/文字可读                                                                                                                                                                                                                                                            | F-508 主题对齐（light/dark 双出图）                                                                                                                                            |
| `shot-editor-realtasks.png`  | 1082×763  | M1 真任务（dark）                  | 真机 2 个 running 任务             | T-2 / T-1 卡片、`运行中 2 / 全局 9`、卡片正文露**裸 kind `launched`**、页面底部出现横向滚动条                                                                                                                                                                                        | 两个问题分别由 `e4c5f9a8`（token 色 + fluid 布局）与波次 2（kind 抑制）修；回归点 `board.test.tsx`「timeout_final → 超时收尾：抽屉翻译、卡片正文不露裸 kind」「数据流：推送…」 |
| `audit-light.png`            | 1425×763  | M1 审计时点（light）               | 审计发现的视觉缺陷留证             | 卡片被灰洗（非 token 色）、顶栏文案 `运行中 2 / 全局 9`、卡片正文裸 `launched`、running 卡带暂停/注入                                                                                                                                                                                | 修复留证见下一行；色值口径由 `board.test.tsx` 的 token 类断言 + harness 图守住                                                                                                 |
| `fix-dark-1425.png`          | 1425×763  | M1 审计修复后（dark）              | 审计 pass 后的真机看板             | token 化配色、2 张 running 卡（黄 pill + 暂停/注入 + unseen 点 + 28m 经过时长）、空泳道引导文案齐全、无横向滚动                                                                                                                                                                      | `board.test.tsx`「lane 渲染与分组」「M1 卡片快捷动作」「unseen 标记」                                                                                                          |
| `fix-light-1425.png`         | 1425×763  | M1 审计修复后（light）             | 同上（light）                      | light 主题下同样的正确配色                                                                                                                                                                                                                                                           | F-508                                                                                                                                                                          |
| `wave1-dark.png`             | 1145×763  | 波次 1（00:21）                    | 数据面 + globalCap + kind 抑制     | `运行中 0 / 名额 8`（globalCap 生效，此前显示 Σ 项目 limit 9）、完成 lane 两张 failed 卡（`失败` pill + `qoder` + 41m），卡片正文**不露**裸 kind                                                                                                                                     | `board.test.tsx`「全局并发名额（snapshot.globalCap）」「failed 卡留在 done lane」；`observer.test.mjs`「FleetSnapshot.globalCap」                                              |
| `wave1-light.png`            | 1145×763  | 波次 1（00:19，比 dark 早 2 分钟） | 同一看板，kind 抑制落地前          | 同布局，但卡片正文露出裸 `timeout_final` 一行                                                                                                                                                                                                                                        | 说明 kind 抑制在波次 1 收尾时点落地；最终态由波次 2 图与 `board.test.tsx` 断言固定                                                                                             |
| `wave2-dark.png`             | 1145×763  | 波次 2（08:22）                    | 波次 2 接线后回归首屏              | 名额 8、五泳道、完成 lane 2 张 failed 卡（无裸 kind、经过时长 8h 43m 说明跨长时间存活）、明暗配色正确                                                                                                                                                                                | 波次 2 新能力（diff 分页 / why / 聚焦终端 / 无头底座）**没有真机抽屉出图**，只有单测 + harness 口径；见 §2.3 缺口                                                              |
| `wave2-light.png`            | 1145×763  | 波次 2（08:22）                    | 同上（light）                      | 同上                                                                                                                                                                                                                                                                                 | 同上                                                                                                                                                                           |
| `shot-wave4-board-dark.png`  | 1145×763  | 波次 4（09:34，真机 T-1…T-4）      | 真任务看板（dark）                 | `运行中 0 / 名额 8`、完成 lane 4 张卡：T-4/T-3 为 `qoder-cli` 无头真机跑完的 `完成` 卡，正文直接是回收提示「T-3 已结束（done）：工作区 C:/Users/Admin/orca/workspac…」（`recycle_hint` 的 payload.text 透传），分支 chip `fleet-agent/agent-T-3/4`；T-1/T-2 为 `失败` 红卡（9h 54m） | `board.test.tsx`「详情抽屉回收区」「时间线 recycle_hint」；`task-actions.test.mjs`「F-405 recycle_hint 事件」；请求面真机记录见 §2.4                                           |
| `shot-wave4-board-light.png` | 1145×763  | 波次 4（09:34）                    | 同上（light）                      | light 下同样的 4 张完成卡与回收文案，配色可读                                                                                                                                                                                                                                        | F-508                                                                                                                                                                          |
| `shot-panel.png`             | 349×1054  | M0                                 | 右栏迷你面板                       | 「Fleet」+ `M0` badge + 占位文案「迷你面板：M1 接入摘要与需要你处理计数。」                                                                                                                                                                                                          | **时点留证**：占位形态已被 `f59460f8`（F-504 真数据）替换，当前口径见 `src/panel-mini.tsx` + `src/panel-mini.test.tsx`（12 条）                                                |
| `shot-statusbar.png`         | 2708×24   | M0                                 | 状态栏整条                         | 右端可见 Fleet 项                                                                                                                                                                                                                                                                    | `orca-plugin.json:37-44` 声明；`--status-bar` 出图                                                                                                                             |
| `shot-statusbar-right.png`   | 700×24    | M0                                 | 状态栏右半                         | Fleet 项位于右端组内                                                                                                                                                                                                                                                                 | 同上                                                                                                                                                                           |
| `shot-statusbar-zoom.png`    | 960×72    | M0                                 | 状态栏放大                         | Fleet 图标 + 文案可读                                                                                                                                                                                                                                                                | 同上；命令 `fleet.openBoard` 当时（现在仍是）无 handler → 点击无反应，见波次 3 in-flight                                                                                       |
| `shot-window.png`            | 2708×1154 | M0                                 | 整机窗口                           | 右栏 Fleet 面板 + 状态栏 Fleet 项 + 左栏 acceptance 目录 + orca「Bots 协同工作」引导弹窗                                                                                                                                                                                             | 证明插件在真实 orca 窗口里被加载并挂载贡献点（非合成图）                                                                                                                       |
| `board.fleet`                | 文本 42B  | M0                                 | 看板入口样例                       | 两行注释；看板不读内容，只当 `.fleet` customEditor 入口                                                                                                                                                                                                                              | `orca-plugin.json:21-29`；`orca plugin shot local.fleet-console --editor acceptance/board.fleet`                                                                               |

### 2.2 视觉审计 harness（`acceptance/audit-harness/`）

harness 不是真机 orca：它把 `editor/board.tsx` 打成 `board.bundle.js`，在 headless Edge（msedge channel）里
用镜像的 orca token（`harness.html` 内 `--orca-*` 明暗两套）渲染**合成任务数据**（T-1…T-8，8 条覆盖
`paused / pending_approval / running×2 / wait_review / queued / done / failed`），按
`?state=board|drawer|modal|empty&theme=dark|light` 出图。重跑：`node acceptance/audit-harness/shoot.mjs`
（尺寸/状态表在该文件 23-35 行），布局量测：`node acceptance/audit-harness/measure.mjs`。
**遵守仓库规则：只喂 mock 数据，不含真实任务。**

| 文件                                         | 视口     | 主题  | 读图所见验证点                                                                                                                                                                                                                                                                                                                                                                                                | 对应测试                                                                                                                                      |
| -------------------------------------------- | -------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `board-dark-1425.png`                        | 1425×763 | dark  | 五泳道全状态矩阵：需要你 2（`已暂停`+提问块+续跑、`待确认`+批准/驳回）、运行中 2（黄 pill + 暂停/注入 + 分支 chip）、待审 1（通过/驳回）、排队 1（「排队中：项目名额已满」）、完成 2（`完成` 绿 pill / `失败` 红 + 「timeout after 1800s（已自动续跑 1 次）」）；顶栏 `运行中 3 / 名额 9` + 进度条；unseen 红点                                                                                               | `board.test.tsx`「lane 渲染与分组」「M1 卡片快捷动作」「过滤 chips」「unseen 标记」；`board-projection.test.ts`「分组与计数」「全局并发名额」 |
| `board-light-1425.png`                       | 1425×763 | light | 同矩阵在 light 下的配色（状态色可读、scrim/卡片层次正确）                                                                                                                                                                                                                                                                                                                                                     | F-508                                                                                                                                         |
| `board-dark-1082.png`                        | 1082×763 | dark  | 中等宽度下五泳道仍并排、卡片文案截断但不溢出                                                                                                                                                                                                                                                                                                                                                                  | `board.test.tsx` 布局类断言（DOM 结构）；视觉项靠图                                                                                           |
| `board-dark-760.png`                         | 760×763  | dark  | 窄宽度下泳道横向流动（完成 lane 滚出视口）、顶栏 chips 换行、无整页横向滚动条                                                                                                                                                                                                                                                                                                                                 | 同上（fluid 布局，`e4c5f9a8` 引入）                                                                                                           |
| `drawer-dark-1425.png`                       | 1425×763 | dark  | 详情抽屉（T-5 待审）：标题、`待审` pill、`qoder`、`fleet-agent/agent-T-5`、`base dev`、`wmym/DeepTutor#12`、四格统计（`1:00:00 运行时长` / `23 turns` / `96400 tokens` / `+42 −7 改动`）、事件流、DIFF 头部 `+42 −7`、底部通过/驳回                                                                                                                                                                           | `board.test.tsx`「详情抽屉」「详情抽屉事件流」「操作按钮」「详情抽屉 diff 分页查看」「详情抽屉为什么」                                        |
| `drawer-light-1425.png`                      | 1425×763 | light | 同上 light；scrim 压暗背景正确                                                                                                                                                                                                                                                                                                                                                                                | F-508                                                                                                                                         |
| `drawer-dark-2400.png`                       | 2400×900 | dark  | 宽视口：泳道变宽、卡片标题不截断（可见完整中文标题），抽屉固定宽度右浮不拉伸                                                                                                                                                                                                                                                                                                                                  | 布局断言 + 视觉项                                                                                                                             |
| `drawer-light-2400.png`                      | 2400×900 | light | 同上 light                                                                                                                                                                                                                                                                                                                                                                                                    | 同上                                                                                                                                          |
| `modal-dark-1425.png`                        | 1425×763 | dark  | 新建任务弹层：`标题（1..200 字符）`、`任务说明 prompt（发给 agent 的首条消息）`、`项目（agent 会在这个项目里建 worktree）`= DeepTutor、`智能体`= QoderCli，以及 F-101 三个数字入口 `超时秒数（留空默认 1800）`=1800、`回合上限（无头留空默认 200，TUI 留空不限制）`=200、`预算 USD（仅记录，暂不拦截）`=2.5，取消/创建；背景 scrim。**D28 改文案后用 esbuild 0.28.2 重新打包 bundle 并重跑 `shoot.mjs` 出图** | `board.test.tsx`「新建任务模态（fleet.createTask）」5 条 + F-101 数字入口断言；`task-actions.test.mjs` createTask 校验                        |
| `modal-light-1425.png`                       | 1425×763 | light | 同 `modal-dark-1425` 内容在 light 下的配色：标题/说明/项目/智能体 + F-101 三个数字入口（1800 / 200 / 2.5 占位）均可读，scrim 压暗背景正确                                                                                                                                                                                                                                                                     | F-508 + F-101                                                                                                                                 |
| `empty-dark-1425.png`                        | 1425×763 | dark  | 空态：`运行中 0 / 名额 0`、引导条「还没有任务 · 新建任务并批准后，调度器会自动派发 agent。」+ 新建任务按钮、五泳道各自空态文案                                                                                                                                                                                                                                                                                | `board.test.tsx` 空快照兜底 + `board-projection.test.ts`「空快照与异常输入」                                                                  |
| `empty-light-1425.png`                       | 1425×763 | light | 同上 light                                                                                                                                                                                                                                                                                                                                                                                                    | 同上                                                                                                                                          |
| `tree-dark-1425.png`                         | 1425×763 | dark  | 项目树（DOM+SVG）在深色下：指挥台→项目→任务三档、黄色根条、血缘边 2 条（T-2/T-1 挂 T-4，虚线橙=依赖）、done 默认不上图、图例 5 档                                                                                                                                  | `board.test.tsx` 树用例（F-714–F-721）                                                                                                        |
| `tree-light-1425.png`                        | 1425×763 | light | **F-722 取证**：同一棵树切浅色主题后表面/文字/边框全部跟着宿主 token 反色（白底深字、点阵可见），语义状态色（黄在飞 / 橙依赖 / 红失败 / 绿完成）不跟主题漂                                                                                                          | `board.test.tsx`「F-722：树配色走宿主 token，裸色只剩语义状态色」                                                                             |
| `split-dark-1425.png`                        | 1425×763 | dark  | **F-723 取证**：一句话拆成 3 张 → 拆单确认面。头是「智能拆单」，翻页 `第 1/3 张` + 三颗圆点（当前黄），首张无上游故关系行空着、`‹` 禁用；提交钮写「创建 3 张」                                                                                                        | `board.test.tsx`「F-723 一句话拆单」                                                                                                          |
| `split-rel-light-1425.png`                   | 1425×763 | light | 同一面翻到第 3 张：关系行 `父任务 #1`、项目回落成该张自己的 `acceptance`（不是第一张的 DeepTutor）、`跳过这张` 常驻；整面在浅色下可读                                                                                                                                                                                              | 同上（跳页 + 关系行 + 逐张真发）                                                                                                              |
| `board.bundle.js`                            | —        | —     | harness 用的打包产物；F-723 取证时用 esbuild 0.28.2 重新打包：`node node_modules/esbuild/bin/esbuild plugins/fleet-console/editor/board.tsx --bundle --format=esm --target=es2022 --outfile=acceptance/audit-harness/board.bundle.js`（4998 行 / 229KB，含 DOM 树渲染器与拆单面）。**旧帧未重跑**：重打后整套出图会把别的波次已入库的图覆盖掉                                                                                                                                          | 重跑 `shoot.mjs` 前需重新打包                                                                                                                 |
| `harness.html` / `shoot.mjs` / `measure.mjs` | —        | —     | 合成数据、出图与量测脚本。`shoot.mjs` 传帧名只跑那几帧（不传才整套跑）——整套会把别的波次已入库的证据图一起覆盖掉                                                                                                                                                    | 见上                                                                                                                                          |

> **harness 图的时点提醒**：`board.bundle.js` 里搜不到「为什么 / 上一页 / 聚焦终端」——
> 这批图是波次 1 之前的审计时点（12-07 23:37），**没有**波次 2 的 diff 分页控件、why 决策链区、
> 聚焦终端按钮。那三项目前只有单测证据（`board.test.tsx` 对应 describe + `main-wiring.test.mjs`），
> 真机/harness 出图待补。
>
> **F-101 重打包取代该时点（2026-12-09）**：上段仅描述 12-07 旧 bundle；F-101 已用当前 `board.tsx`
> 重新打包 `board.bundle.js` 并重跑 `shoot.mjs`（见上表 modal 两行），新 bundle 已含波次 2 的 diff 分页 /
> why 决策链 / 聚焦终端代码。其余 harness 图随本次重跑一并更新。

### 2.3 证据缺口（如实）

| 缺口                    | 现状                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | 补法                                                                                                                                                                |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 波次 2 新能力的真机出图 | 抽屉 diff 分页 / why / 聚焦终端 / 回收区都没有真机截图（`orca plugin shot` 只能出看板整页，抽屉要人点开）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `orca plugin shot --panel fleet-mini --act`（受窗口状态限制，见下方 `shot --act` 行）或 harness 重打包后补图；能力本身有 `board.test.tsx` DOM 断言 + 真机请求面证据 |
| WSL / SSH 多宿主        | 未测（用户 2026-12-08 拍板暂缓，先做完 Windows 本机）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | WP4.2，三宿主各跑一次完整闭环                                                                                                                                       |
| 无头底座 live 路径      | **已实测**（2026-12-08 T-3/T-4 + §2.7 T-6/T-7）：`qodercli --print --output-format stream-json` 可用，`headless_output` / `headless_result(turns,sessionId)` 真机落库并推进状态；`--max-turns 1` / `--max-turns 6` 两次都在无头侧真拦住（`turns` 正好等于上限、`isError:true`、收口 `agent_error`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 无                                                                                                                                                                  |
| PR 通道端到端           | 本机 hosts 屏蔽 `github.com` / `api.github.com`（只剩 codeload），只到 mock 测试为止；真机 approve 已验到「映射命中 → 缺 token 跳过」这一步                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 网络解禁环境真提一个 PR；上游增量 PR（WP4.3）同理                                                                                                                   |
| 命令面 / 通知面         | **已落地**：`worker/surface/{commands,notifications,status-bar}.mjs` + `fleet.command` 请求面，真机 `fleet.cleanup` / `fleet.showRunning` / `fleet.showAttention` 都跑通（名额 8、待回收 2 个带绝对路径）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 剩 `newFiles` 与 `shot --act`                                                                                                                                       |
| `shot --act`            | **卡在窗口状态，既不是能力缺口也不是面板类型限制**：`--act` 明确要求 orca 窗口处于隐藏/最小化（报错原文 "shot --act needs Orca's window hidden or minimized, so it never clicks under the user"），这道闸按**窗口状态**判定，与目标是 `--panel` 还是 `--editor` 无关。自动化不擅自最小化用户窗口，命令留给人跑一次：`orca plugin shot local.fleet-console --panel fleet-mini --act '[{"press":{"text":"回收提示"}}]' --out acceptance/shot-mini-act.png --json`；editor 目标同样能使 `--act`（如 `--editor acceptance/board.fleet --act '[{"key":"Escape"}]'`）。**校验顺序按目标分叉**：`--editor` 先校验动作形状（只认 click/drag/key，窗口闸在后），`--panel` 先撞窗口闸——所以 panel 那条里 `press` 的形状在窗口最小化之前无从判定，不能拿 editor 对 `press` 的拒绝当成全局形状结论（取证：真机 2026-12-09：--panel+press 与 --editor+key 同报窗口闸，--editor+press 先报形状） | 人把 orca 窗口最小化后跑上面这条（editor 目标同理）                                                                                                                 |
| 树 / 拆单的浅色真机帧 | 真机 `--theme light` 仍要窗口隐藏（见上一行），**F-722 / F-723 的浅色取证改由 harness 替身帧出**：`tree-light-1425.png`、`split-rel-light-1425.png`。同一份 `board.tsx` 打包，只差宿主 token 是镜像的还是真机注入的 |
| 空闲回收专项            | **已实测**（§2.8 T-9）：任务确实还在 `running` 时 `orca plugin restart local.fleet-console` 停掉 worker——重启后不重复 `launch`、不误判终态，宿主事件把 worker 唤回后按**同一个 run_id** 收口（`turns=10`、`agent_done`、`resumed_count=0`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 恢复路径已验；「空闲满 5 分钟自然回收」的触发时点另测（§2.10）                                                                                                      |
| `newFiles` 未命名文件   | 只剩一次人工 UI 动作：`contributes.newFiles` 是**纯声明**（`orca-plugin.json` 里只有 `id/title/extension`，插件侧没有对应 handler 或模板代码），宿主官方校验器 `validate:plugin` 已把它解析成「Fleet Board / `.fleet`」条目并通过（§2.9，`orca-plugin.json: ok`）；看板不读 `.fleet` 内容，新建路径与手动开已有 `.fleet` 是同一个 editor 入口                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 人在 orca 里右键新建一次 **Fleet Board** 即可打勾，无代码可补                                                                                                       |

### 2.4 波次 4 真机链路记录（2026-12-08 09:29–09:34，orca 1.4.295）

命令都是 `orca plugin dev request local.fleet-console <name> [--data <json>]`（dev 键，传目录会报「not a loaded development plugin」），走的就是面板
`plugin.request` 那条桥。两次派发（T-3 / T-4）用 `agentKind=qoder-cli`、prompt 明写「不要读文件、
不要执行命令、只回一句自检完成」，跑完即回收，未向 DeepTutor 主检出写入任何东西。

| 步骤                                                | 实测结果                                                                                                                                                                                                       | 覆盖需求                   |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `fleet.createTask` → `fleet.action approve`         | `{taskId:"T-3"}` / `{ok:true}`；下个 tick 认领                                                                                                                                                                 | F-101、F-102、F-104        |
| 派发后 store 行                                     | `branch=fleet-agent/agent-T-3`、`worktree_name=agent-T-3`、`worktree_path=C:/Users/Admin/orca/workspaces/DeepTutor/agent-T-3`                                                                                  | F-105、F-404               |
| `events` 时间线                                     | `launched`（`runId/paneKey/branch/worktreeName`）→ `headless_output{text:"自检完成"}` → `headless_result{isError:false,turns:1,sessionId:"7113961e-…"}` → `transition running→wait_review (reason agent_done)` | F-201、F-203、F-204、F-206 |
| `fleet.action approve`（wait_review→done）          | `{ok:true, prError:"GitHub token 缺失（…）"}`——**映射已命中**（修 UUID miss 前这里是「项目 "1f60a88f-…" 不在 fork+PR 映射里」）                                                                                | F-403、WP3.4               |
| `fleet.command fleet.cleanup {taskId:"T-3"}`        | `message="T-3 已结束（done）：工作区 C:/Users/Admin/orca/workspaces/DeepTutor/agent-T-3 可回收——git worktree remove \"…\"（或手动删除目录）；插件不会自动回收。"`，`path` 同绝对路径                           | F-405                      |
| `fleet.command fleet.cleanup`（无参汇总）           | `待回收 2 个：T-4 …；T-3 …`                                                                                                                                                                                    | F-405                      |
| `fleet.command fleet.showRunning` / `showAttention` | `运行中 0 / 名额 8；没有运行中的任务` / `没有需要处理的任务（待审 0 · 需你 0）`                                                                                                                                | F-506、F-104               |
| `recycle_hint` 事件落库                             | T-3、T-4 各 1 条（`select kind from events where task_id=? and kind='recycle_hint'`）                                                                                                                          | F-405                      |
| 看板出图                                            | `acceptance/shot-wave4-board-{dark,light}.png`：完成 lane 卡片正文即回收提示                                                                                                                                   | F-501、F-508               |

收尾：`git worktree remove` 掉 T-3/T-4 两个空 worktree 并删除 `fleet-agent/agent-T-3/4` 分支
（两者相对基线 `331675d` 零提交、零改动）。`agent-T-4` 目录当时被 orca 终端句柄占住没删掉，
是个空目录；T-1/T-2 的四个历史 worktree 含真实提交（`95de468`、`404903b`），**保留未动**。

### 2.5 F-303 run 记账真机记录（2026-12-08 09:49–09:53，orca 1.4.295）

`05bb850a` 把 `runs` 表接上状态迁移后，用现网那个带 v1→v3 历史的 `fleet.db` 直接验升级 + 记账：

| 步骤                                                                                   | 实测结果                                                                                                                                                                                                                               | 覆盖需求                           |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `orca plugin dev load` + `fleet.snapshot` 唤醒 worker                                  | 老库原地升到 v4：`_fleet_migrations` = `1,2,3,4`、`kv.schema_version` = `4`、`runs` 多出 `base_turns/base_tokens/turns/tokens` 四列，存量行（0 行）没动、迁移没崩                                                                      | F-603、非功能「worker 随时被回收」 |
| `fleet.createTask`（`agentKind=qoder-cli`，`maxTurns=2`，`timeoutSec=300`）→ `approve` | `{taskId:"T-5"}` → `{ok:true}`；下个 tick 认领，认领即开 run                                                                                                                                                                           | F-101、F-102、F-105                |
| 收口后的 `runs` 行                                                                     | `run_id=<uuid>`、`status=wait_review`、`started_at=01:50:15.083Z`（= `tasks.started_at`）、`finished_at=01:50:25.096Z`、`exit_reason=agent_done`、`turns=1`、`tokens=NULL`（无头 result 没带 token 就按未知记，不写 0）、`base_*=NULL` | F-303、F-601                       |
| `fleet.action approve`（wait_review→done）                                             | `{ok:true, prError:"GitHub token 缺失（…）"}`；`runs` 仍 1 行、未收口行 0——已收口的轮次不会被 `done` 再补一行                                                                                                                          | F-303、F-403                       |

收尾：`git worktree remove` 掉 T-5 的空 worktree（相对基线 `331675d` 零提交）并删除
`fleet-agent/agent-T-5`；同 T-4，目录被 orca 终端句柄占住没删净，是空目录。`git worktree list`
里已无 `agent-T-3/4/5`，只剩 T-1/T-2 那四个含真实提交的历史 worktree。

### 2.6 F-406 audit 读通道真机记录（2026-12-08 12:53，orca 1.4.295）

`50f0a89b` 给 `audit` 表补读通道（`listAudits({ taskId, limit })`）并接进 `fleet.why`。
现网 `fleet.db` 当时有 **37 条 audit**（全部 `json_valid`）：`task.approved` 8、
`observer.poll_error` 7、`launch` 7、`task.created` 5、`pr.skipped` 3、`timeout_resume` 2、
`timeout_final` 2、`observer.post_error` 2、`action.unimplemented` 1；按归属
T-1:7 / T-2:6 / T-3:5 / T-4:5 / T-5:5，无 `taskId` 的 9 条。

| 步骤                                                     | 实测结果                                                                                                                                                                                                                           | 覆盖需求              |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| `plugin dev load`（新代码） + `fleet.why {taskId:"T-1"}` | 链 **15 条 = 7 audit + 8 event**，新→旧；audit 侧 kind 为 `timeout_final` / `launch` / `timeout_resume` / `task.approved` / `task.created` / `action.unimplemented`，条数正好等于库里 T-1 的 7 条——**没有串到别的任务**            | F-406、F-602          |
| 同一条决策的两层信息互补                                 | `timeout_final` 的 event 那条只有裸 kind，audit 那条带 `{"timeoutSec":1800,"elapsedMs":1804877}`；`task.approved` 的 audit 文本是 `wait_review → done`                                                                             | F-301、F-403、S4 追溯 |
| `fleet.why {taskId:"T-3"}`                               | 链 12 条 = 5 audit + 7 event，含 `pr.skipped`——「为什么放行没开出 PR」在链上直接可读                                                                                                                                               | F-403、F-406          |
| 变异验证（改动后必红）                                   | 去掉 SQL 里的 `json_valid` → node:sqlite 直接 `Error: malformed JSON`（脏行会让整条查询炸掉，这层守卫不是装饰）；去掉 `{ taskId }` 透传 / 去掉 limit 夹紧 / 去掉内存 store 的 taskId 过滤 → 对应 4 条断言各自变红，恢复后 519 全绿 | F-406                 |

### 2.7 F-302 `--max-turns` 拦截真机记录 + F-603 停机重启实测的边界（2026-12-08 12:57–13:05，实机）

后端 B（无头 CLI）+ 生产 `fleet.db`，两个任务都建在现网那个 DeepTutor 项目
（`1f60a88f-…`，`base=NULL`），worktree 落在 `C:/Users/Admin/orca/workspaces/DeepTutor/agent-T-{6,7}`。

| 步骤                                                                     | 实测结果                                                                                                                                                                                                                                                                            | 覆盖需求                                                   |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| T-6 `maxTurns:1`（prompt 要它列目录 + 读 README 前 5 行，正常至少 2 轮） | `headless_result` 为 `{"isError":true,"turns":1,"sessionId":"f60a577b-…"}` → `running → failed`，`reason=agent_error`（`actor=scheduler`，`detail.payload.source=headless_result`）；`runs` 行 `turns=1`、`tokens=NULL`；`tasks.turns_total=1`                                      | F-302（`--max-turns` 在无头侧真拦住）、F-301、F-303、F-601 |
| T-7 `maxTurns:6`（prompt 要求 3 次独立工具调用 + 汇总）                  | 同样 `isError:true`、`turns=6`，`tasks.turns_total=6`；`runs` 行 `turns=6`、收口 `agent_error`                                                                                                                                                                                      | F-302、F-303                                               |
| 两次的拦截方是谁                                                         | 都是 CLI 自己停的（`turns` 正好等于上限、`isError:true`），audit 里没有 `reason=turn_limit` 的迁移——无头 kind 在 `agent.tool.before` 里跳过计数（README §4.5），不会双计，worker 只把 CLI 的收口翻成 `agent_error`                                                                  | F-302、F-303                                               |
| 顺带看到的 CLI 权限门                                                    | T-7 的 `headless_output` 里出现「Bash 调用被拒绝，改用 Glob 工具列出 docs 目录内容」——无头 CLI 自己的权限判定在起作用，worker 侧没兜底也照样拦住                                                                                                                                    | 执行基线 B 的行为口径                                      |
| `orca plugin restart local.fleet-console` 后再读库                       | worker 重启后照常出快照，**T-6/T-7 没有被复活或二次派发**：各自仍只有 1 条 `launch`、`tasks.resumed_count=0`、`runs` 各 1 行且都已收口                                                                                                                                              | F-603（只覆盖「重启后不重复认领已完结任务」）、F-105       |
| `fleet.why` 的入参口径                                                   | 真机 `--data '{}'`（无 `taskId`）返回 `action_failed: fleet.why: taskId 必须是非空字符串`——「全量链 ≤50 且 `truncated:true`」只存在于单元层（`main-wiring.test.mjs` 的内存替身断言），抽屉侧永远带 `taskId`                                                                         | F-406、F-504                                               |
| 顺手发现的 runId 口径不一致                                              | `runs.run_id` 是记账行自己的 uuid（T-6 `df69de92-…`），而 `launched` 事件与 `launch` audit 里的 `runId` 是宿主身份串（`identity:wt2:local:a29fea90-…`）——两个 id 空间对不上，跨层追溯只能靠 `task_id` + 时间窗。不影响当前功能，但「一次运行的全链路」拿 runId 串不起来，记为后续项 | F-303、F-406                                               |

**没验到的部分（当时）**：原打算「任务跑到一半停 worker」，实际没做到——无头任务 14–30 秒就收口
（T-6 `05:01:31Z→05:02:01Z`、T-7 `05:01:48Z→05:02:14Z`），restart 落在 `05:02:38Z`，两个任务早已完结。
所以这一轮只成立「重启后不复活已完结任务」；「运行中被停 → 接回同一轮次」由 §2.8（T-9）补上。

清理：T-6/T-7 已从 `git worktree list` 注销、分支 `fleet-agent/agent-T-{6,7}` 已删（两者相对基线零提交），
`D:/project/DeepTutor` 现在只剩 T-1/T-2 那四个含真实提交的登记。目录侧 `agent-T-4/5/7` 被 orca 终端句柄
占住删不掉（`git worktree remove` 报 `Permission denied`），逐个 `ls -A` 确认**都是空目录**，等人关掉
那些终端面板即可删；插件的回收提示（F-405）给的正是这类路径。

### 2.8 F-603「运行中被停」真机记录（2026-12-08 13:12–13:15，orca 1.4.295）

补上 §2.7 里没掐准时机的那条：这次把 stop 落在任务**确实还在跑**的窗口里。同样建在现网 DeepTutor
项目（`1f60a88f-…`），无头底座。

| 时刻（UTC）                                   | 实测                                                                                                                                                                                                      | 说明                                                                   |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `05:13:05.272`                                | T-9 被认领，`runs` 开出 `run_id=a913bc69-…`（`status=running`、`finished_at=NULL`）                                                                                                                       | F-303 认领即开轮                                                       |
| `05:13:07.605`                                | `launched` 事件 + `launch` audit 各 1 条，`paneKey=term_dd1f1b6…`                                                                                                                                         | 一次派发                                                               |
| `05:13:15.298`                                | 已有 2 条 `headless_output`，task 仍 `running`                                                                                                                                                            | 确认「还在跑」                                                         |
| `05:13:24`                                    | `orca plugin restart local.fleet-console` → 宿主回 `Stopped local.fleet-console's worker; its next command or event starts the current code.`                                                             | 停机点                                                                 |
| 停机后 4s 读库                                | task 仍 `running`、`runs` 仍恰好 1 行且未收口、`launch` audit 仍 1 条、`resumed_count=0`、事件数仍 4                                                                                                      | **不重复认领、不误判终态**（F-603 的核心口径）                         |
| `05:13:48.382/.383`（我这边没有任何主动请求） | 补齐 `headless_output` / `headless_result{isError:false,turns:10}` / `transition running→wait_review (agent_done)`，收口在**同一个 run_id** 上：`runs.turns=10`、`tasks.turns_total=10`、`launch` 仍 1 条 | worker 被宿主事件自动唤醒续上原来的轮次，没另起一轮                    |
| 对照组 T-8（`maxTurns:14`）                   | 9 轮自然跑完 → `isError:false` → `wait_review`、run 收口 `agent_done`、`turns=9`                                                                                                                          | 说明 §2.7 的 `isError:true` 确实是回合上限触顶，而不是无头底座默认失败 |

结论：**「worker 随时被回收」这条非功能要求在真机停机场景下成立**——停机不打断宿主里的无头 CLI，
重启后的 worker 凭库里的 `running` + 未收口 run 行接回同一轮次，不产生第二次 `launch`、不产生第二条 run 行、
不虚增 `resumed_count`。仍没掐表的是「空闲满 5 分钟被宿主自然回收」这个触发本身（§2.10 单独验）。

清理：T-8/T-9 相对基线 `331675d` 零提交、工作区零改动（两个 prompt 都写明「不要修改任何文件」），
worktree 已注销、分支 `fleet-agent/agent-T-{8,9}` 已删；目录 `agent-T-8`、`agent-T-9` 与 §2.7 那三个
同样是 orca 终端句柄占住的空目录。

### 2.9 宿主官方校验器对 manifest 的判定（2026-12-08 13:18，`validate:plugin`）

上游那条路径是 CLI 的 `orca plugin validate` 同一个实现（`config/scripts/plugin-authoring/content-validation/validate-plugin-files.mjs`，
含 schema 校验、host-call 校验、严格 artifact 检查），拿它跑本插件目录：

```
plugins\fleet-console\orca-plugin.json: ok
Catalog source path: "plugins/fleet-console"
Catalog release entry：version 0.1.0 / execution trusted-worker / minimumOrca 1.4.291
                        contentHash cbb4c4d85f883b93…（HEAD `5cac1afa`）
contributes 解析出：panels Fleet、commands（Fleet: 打开作战地图 等）、customEditors Fleet Board `.fleet`、
                    newFiles Fleet Board `.fleet`、statusBarItems 舰队 / 舰队：无告警
capabilities：workspace:read|write|create、agent:read|launch、terminal:send|read、
              notifications:show、history:read、storage:own、settings:own、secrets:own
fileTypes / editorFileTypes：fleet
```

零 error、零 warning，唯一一句提示是「uncommitted changes are not in this release; commit them first」
（针对 catalog release 条目，不是校验失败）。意义：**`contributes.newFiles` 不是「声明了但没人认」**——
宿主自己的校验器把它解析成了「Fleet Board / `.fleet`」新建条目，所以 §2.3 里那条只剩人工右键确认一次，
不存在代码缺口。

### 2.10 F-603「空闲回收」探针 + 日志里挖出的一次真实崩溃（2026-12-08 13:15–13:26，实机）

已钉住的部分：

| 观测                                                            | 事实                                                                                                                                                                                                           |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 空转 5m50s（`05:15:49Z` → `05:21:39Z`，期间一条插件请求都不发） | 唤醒后 `fleet.snapshot` 返回 `revision 15`，任务数据无损                                                                                                                                                       |
| 同一窗口的持久状态                                              | `audit` 最大 id 仍是 `49`（最后一条 `launch T-9` @ 05:13:07.606Z）、`orca plugin logs` 尾部无新行 → **「被回收」这件事在插件持久状态里不可观测**，只能从进程/内存态侧面判                                      |
| 进程采样（约 40s 一次）                                         | `sample 1 @ 05:22:29Z pid 78716` → `sample 2 @ 05:23:09Z pid 62704`。看着像换了进程，但这一列只按 `Name='orca.exe'` 粗过滤，**不足以证明换的就是 fleet-console 那个 host**，所以不当结论用，改用下面更硬的信号 |

**更硬的信号：`revision` 是内存态，冷启动必然回到 0。** `worker/main.mjs:670` 写死的契约就是
「activate 后首查 `fleet.snapshot` 仍为 `revision 0`」；而 `editor/board-projection.mjs:120` 与
`editor/board.tsx:84` 只把 `revision` 透传展示，**没有 `next.revision <= prev.revision` 就丢弃的水位线逻辑**
——所以「回收后冷启动」对前端无害，同时它给了一个可观测探针：空转后再查，`revision` 从 `N>0` 掉回 `0`
即证明 host 换过人（采样窗口 `05:25:14Z` 起：基线 → +45s → +375s → +395s 各查一次 `revision` 与 host pid，
中间零请求，结果补在本节末尾）。

顺手挖到的一条真事，比「空闲回收」更值钱：`orca plugin logs` 里留着 `2026-12-08T01:03` 的一串

```
warn  worker failed to start: [plugin:local.fleet-console] worker crashed:
      ReferenceError: Cannot access 'taskActions' before initialization
      at activate (…/worker/main.mjs:493:5) ; restart 1 in 500ms
...   ; restart 2 in 2000ms
...   ; restart 3 in 5000ms
error worker failed to start; marked errored after repeated failures
```

那是波次 3 收尾时一个中间提交态的真实崩溃（`const taskActions` 被它上面的注册路径先摸了）。当时没记下来，
现在它在证据上有两个用处：① **宿主的重启监督策略是实测出来的**——退避 500ms / 2s / 5s，三次之后
`marked errored` 放弃，这解释了 §2.7、§2.8 里「restart 之后要等一会儿才接活」；② 这个插件的 worker
**崩过、且被宿主救回来过**，不是纸面推演。当前代码没有这个问题，两条证据：`grep -n taskActions worker/main.mjs`
→ 声明在 `:510`、首次使用在 `:522`（`:468` 只是注释）；`05:24:35Z` 主动 `orca plugin restart` 冷启动后，
`05:24:55Z` 的 `fleet.snapshot` 正常返回 `revision 0`，`05:2x` 没有任何新崩溃行。

**自然回收这次真测到了**（补 §2.10 的结论）：`05:25:14Z` 基线 `revision 2` / host pid `39228`；`05:26:00Z`
同进程 `revision 7`（期间零外部流量，`revision` 每轮询 +1，45s 涨 5 正好对上 10s 轮询常量）；随后
`05:26:01Z → 05:31:31Z` 整整 **6m15s 一条插件请求都不发**，再查是 `revision 6` / host pid `69716`。
两个独立信号同时指向冷启动——进程号换了，且**内存计数器倒着走了**（7 → 6 只可能是归零后又被轮询推上去）。
持久面毫发无损（任务、runs、audit 全在）。这条和 §2.8（运行中被停仍按同一 `run_id` 收口、不重复派发）、
§2.10 上文（真实崩溃 + 宿主 500ms/2s/5s 退避重启）合起来，**F-603 的「worker 被回收后重启能恢复调度」
在自然回收与人为停机两种路径上都有实录**，不再只靠单测撑着。

### 2.11 生产库 v4→v5 升级与首屏往返计时（2026-12-08 13:36–13:39，实机）

- **F-601 的 `events.run_id` 迁移在生产库上真跑过**：worker 冷启动后读
  `%APPDATA%/orca/plugins-data/fleet-console/fleet.db`，`kv` 表 `schema_version = 5`，
  `pragma table_info(events)` = `id,task_id,kind,payload,at,run_id`。旧行（T-1…T-9 的 49 条 audit 与既有事件）
  未被破坏，`run_id` 对历史行为 NULL——这正是「可空归属列 + 只给新事件盖章」的期望形状（升级前已备份
  `fleet.db` / `-wal` 到临时目录）。
- **§4.2 的「首屏」数据面有数了**：`orca plugin dev request … fleet.snapshot` 连续三次往返
  **448 / 497 / 495 ms**（另两次采集 442 / 483 / 507 ms），且这已包含 CLI→IPC→worker 的全部开销，
  是上界而非纯渲染耗时。口径说清楚：**这不等于「地图首屏 < 1s」**（后者还要算 frame 挂载与首次绘制），
  但它把「数据拉取」这一半从「无实测」变成了「实测 < 0.5s」。渲染半边仍要靠 `shot --editor` 的
  `settled` 字段与出图计时佐证。
- 顺带把两处脚本坑记下来，免得下次重踩：`fleet.createTask` 的 `agentKind` 只接受
  `qoder | qoder-cli | claude-code | qoder-cn`（写 `qodercli` 会被校验拒绝），且 **必须**带
  `projectId`（报「必须是当前快照项目集合里的项目 id」）；JSON 载荷里不能出现未转义的双引号。

### 2.12 波 C/D 真机批：三处自伤、两个真缺口（2026-12-08 05:39–05:52Z）

这一批的目的：把 §3 里「只欠真机记录」的 M2「各自分支有提交」/F-201 隔离对照/F-205 注入/F-306 熔断/
F-401+F-402 真实 diff 一次做完。结果**没做完**，但把两处真缺口和四处我自己脚本的假信号挖了出来。

**自伤（不是产品缺陷，但必须先记账，否则下一轮又会误判）**

1. `probe()`/`status()` 用 `where id=?` 查 `'T-10'`：`tasks.id` 是整数 rowid（10、11…），人类可读主键在
   `tasks.task_id`。于是六轮 poll 全打 `gone`，我一度以为任务消失了。正确写法：`where task_id=?`。
2. `base: "331675d"` 在 orca-fleet-console 与 ai-fleet-console 两个仓库里都不存在
   （`git cat-file -t 331675d` → `fatal: Not a valid object name`）。但真机证明**非法 base 并不阻断派发**：
   T-11 带同一个非法 base 在 05:50:09 正常 `launched` 并落库 `branch`/`worktree_path`，16s 后收口
   `wait_review`。所以宿主对无效 `baseBranch` 是回退而非报错——这条要报给上游（见 §「未收口」）。
3. `projectId: 1f60a88f-8ee5-4ef2-a7c9-13c4effd4cc9` 是 **DeepTutor** 项目，不是 orca-fleet-console。
   真凭据：T-11 的 `launched` payload 里 `worktreePath = C:/Users/Admin/orca/workspaces/DeepTutor/agent-T-11`。
   推论（重要，纠正 §2.11 与两份对账表的口径）：**此前所有「worktree 隔离」真机记录的工作树都不在本仓库里**，
   所以 M2 的「各自分支有提交」在本仓库从未真正发生过，`git worktree list` 只有主目录一条。
4. `orca plugin dev request <key> <name>` 少写 `--data` 时 CLI 报
   `Unknown command: plugin dev request local.fleet-console fleet.snapshot {}`——是**参数缺失**，
   不是 worker 卡死；我据此差点误判成 worker 无响应。

**真缺口 A：无头底座没有写权限，M2 验收无法达成（阻塞项）**

T-11 被要求「新建 fleet-evidence/B.txt 并 git commit」，`headless_output` 事件里 agent 原话：

> 无法完成：Write 工具调用被环境自动拒绝——本会话没有审批通道，任何需要审批的操作都会被直接拒绝，
> 且不允许重试或绕过。

根因定位到 `worker/host/orca-runner.mjs:87`：`HEADLESS_PRINT_FLAGS = '--print --output-format stream-json'`
——**没有任何 auto-accept / 权限模式旗标**，`buildHeadlessCommand`（`:129`）也只透传 `--max-turns`。
所以底座 B 派发的任务天然只能读不能写，F-401 `change_summary`、F-402 真实 diff、M2「各自分支有提交」
在它上面永远拿不到数据。这不是「欠一条真机记录」，是实现缺了一半。

**真缺口 B：worker 在派发途中被回收，会留下一个「running 但没有 launched」的孤儿行，直到 1800s 护栏才收口**

T-10 于 05:39:54 被认领：`tasks.status=running`、`runs` 行 `be7eb2a7…` 开着，但**没有 `launched` 事件、
没有 `launch` audit**（`audit where kind='launch'` 最后一条停在 05:13:07），`worktree_path`/`branch` 全 NULL。
worker 在 05:45 前后自然回收过一次（`revision` 归 0），**这次回收正好打在 `runner.launch` 的 await 上**：
派发中的 host 调用随进程消失，`launched` 永远补不上，而重启后没有任何逻辑认领这种孤儿行——
它只能等 `enforceTimeouts`（`fleet-scheduler.mjs:447`，按 `startedAt` + `timeoutSec` 判定）在
05:39:54 + 1800s = **06:09:54** 把它收口。也就是说 F-603 的回收语义（「worker 回收不杀 agent」）
与 F-304 的超时护栏之间有一条缝：**被杀掉的不是 agent，而是还没落库的那次派发本身**，
看板在这 30 分钟里显示一个假的「运行中」。

**这里有一段我先判错、后证伪的推理，按错误也留档**：我一度据此认为「一次挂住的派发会饿死整个队列」，
证据是 T-11…T-15 排队 9 分钟无人认领、`pause T-10` 后 T-11 在 5 秒内 `launched`。
但那是**并发上限按设计生效**，不是饿死：`DEFAULT_SCHEDULER_CONFIG.projectLimit = 3`
（`fleet-scheduler.mjs:41`），同项目（DeepTutor）当时的 active 任务是 T-10(running) + T-8(wait_review)

- T-9(wait_review) = 3 个，`ACTIVE_STATUSES` 把 `wait_review` 计入占用——正好是状态栏那个
  「并发占用：运行中 + 待审 3 / 名额 8」读数。pause 掉 T-10 让占用降到 2，队列立刻放行。
  `dispatch()` 顺序 `await` 每个派发确实没有单独超时，但 `enforceTimeouts` 在每轮 `tick()` 里都先于
  `dispatch()` 执行，且对任何有 `startedAt` 的 `running` 行都判 `timeoutSec`，所以最坏饿死时长被 1800s 兜住，
  **不存在「无限卡死」**。真正的缺陷只剩上面那条孤儿行语义。

**顺带证伪的一条怀疑**：`worktree_path`/`branch`/`worktree_name` 落库是正常的（T-11 三列都有真值），
`fleet.diff` 在波 C 报「任务缺少 worktreePath」纯粹因为 T-10 根本没派发成功。

**F-601 真机复核（v5 盖章分布，05:52Z）**：`launched` 1/12 有值、`transition` 2/34 有值，
新收口的 T-11 两条（`launched` + `running→wait_review` 的 `transition`）都等于 `runs.run_id`
`e6e83f4f-31d6-4d65-8014-886e28fe90cd`，历史行保持 NULL——迁移与盖章方向正确。
但 **`headless_output` 0/22、`headless_result` 0/8 全未盖章**：这两类恰恰是 agent 的实际产出，
`fleet.why {taskId, runId}` 一旦按 run 收窄就会把输出全丢掉。所以 F-601 只算「一半落地」，
补齐点在无头事件写入处（`worker/main.mjs` 的无头 ingest），已列入未收口。

**§4.2 计量补一条**：`fleet.snapshot` 三次往返 513 / 516 / 514 ms（与 §2.11 的 442–507 ms 同量级，
仍是含 CLI→IPC 的上界）。

**波 C 出图（4 张，05:39–05:46Z，`acceptance/`）**：`shot-wave5-statusbar-clean.png`、
`shot-wave5-statusbar-alert.png`（`运行中 3 / 名额 8` + `⚠⚠ 待审 2 · 需你 0`）、
`shot-wave5-board-realcommits.png`、`shot-wave5-mini.png`。看板图里 16 个任务分列
运行中 1 / 待审 2 / 排队 5 / 完成 7，卡片带 `qoder-cli`、`运行中`/`待审`/`排队`/`失败`/`完成` chip、
`暂停`/`注入`/`通过`/`驳回` 按钮与 `fleet-agent/agent-T-9` 分支名。
一处**看着像 bug 其实不是**：表头「运行中 3」与「运行中」列的 1 张卡片不一致——它是并发占用读数，
`board.tsx:781` 的 title 写明「并发占用：运行中 + 待审 ${used} 个 / 名额 ${cap} 个」，
1 running + 2 wait_review = 3，与 DB 计数一致。

## 3. 逐条需求对账（36 条 F-xxx + PRD §4 六条非功能）

两份明细表（每条都给「实现位置 file:line / 证据类型 / 证据指针 / 状态」）：
`docs/requirement-audit-1xx-3xx.md`（F-101…F-306，18 条）、`docs/requirement-audit-4xx-6xx.md`
（F-401…F-603，18 条 + §4.1–§4.6）。口径与 §2 一致：**绿色单测不算真机证据**，真机只认本文 §2 的实录。

盘点：闭环 16 条 / 部分 26 条 / 未做 0 条。「部分」分两类，性质完全不同，混在一起看会误判进度：

> **口径时效（2026-12-09 17:05+08:00）**：本行是波 R 之前的旧快照，**不再作为进度依据**，只留作过程证据。
> 当前口径见 `milestone-coverage.md` §1.2（42 项 = 已实现且真机验证 36 / 部分 5 / 外部阻塞 1）
> 与 §10（波 14b/15 收口、全线 36 文件 1593 用例）。

**(a) 只欠真机记录（代码与单测都在）**——F-106（无拆单样本）、F-205（注入无送达实录）、F-206（无续跑实录，
且无头 resume 明确未开放）、F-302（TUI 计数侧的 `turn_limit` 拒绝从未真机触发）、F-303（token 通道两次真机都
NULL）、F-304 / F-305 / F-306（§2.6 的 37 条 audit 普查里没有 `turn_limit_deny` / `circuit_open`，
F-305 也缺「手动建 worktree 不受影响」的对照）、F-402、F-404、F-405 自动化半边（外因，见 `upstream-pr-handoff.md`）、
F-406 之外 F-502 / F-503 六动作 / F-505 / F-507、F-601 真机半边、§4.2「首屏 < 1s」从未掐过表。

**(b) 代码半边真缺**——F-101「可选 brief 文件」（全插件 `grep -i brief` **0 命中**，本次复核）、
F-103 稳定去重键（`editor/board.tsx:783` 每次开弹层随机生成，没有从 brief/issue 推 key 的逻辑）、
F-401 `change_summary` 与 `diff.patch` 产物落库（只有按需拉 diff）、F-601 `tool_call` 事件 kind
（`classifyHeadlessEvent` 只认 assistant/result）与 `events.run_id`（`pragma table_info(events)` 实测
= `id,task_id,kind,payload,at`，**没有 run_id**，`listEvents(taskId)` 是唯一读口 `worker/store/fleet-store.mjs:921`）、
F-508 `editor.readTypography`（插件内 0 调用，只在类型桩里）、F-202/F-303 的 `agent.launch` 桥与
`budget_usd` 列都是「有接口无执行者」的死通道、§4.4 直连 git 的「显式开关」**已落地**（`allowLocalDirectGit` 设置 + `worker/host/direct-git-policy.mjs` 闸门 + `activate` 里 `bindDirectGitPolicy(orca)` 接线；git-diff / git-diffstat / github-pr / change-summary / readForkHead 五处直连点先问闸门，读不到设置 fail-open。本行原结论已过期）。

一处**对审计结论的纠正**：`requirement-audit-1xx-3xx.md` 把 F-202 判「部分」，理由是
`host.agent.launch` 包了却没人调（`worker/host/orca-host.mjs:192` 是唯一声明）。但 PRD F-202 原文把
「`workspace.create{agent,prompt}` / `agent.launch` / `agent.resume`」三个**并列**当底座 A 的实现方式，
而 TUI 路径实际走的是第一个（`worker/host/orca-runner.mjs:416` 起
`host.workspace.create({ name: 'agent-<id>', agent: resolveAgentKind(...), prompt })`），验收项
「任务启动后 orca 出现对应 workspace 与 agent」由这条满足。所以 **F-202 按字面已闭环**，
`agent.launch` 只是未被使用的包装，记为死代码而不是缺口。

> **2026-12-09 追记（不改写上面的历史结论）**：那层死包装已由 F-202 收口任务删除（`455265bf`，
> 合并进主线 `4e69edad`），本节开头「F-202/F-303 的 `agent.launch` 桥……都是『有接口无执行者』的死通道」
> 对 F-202 这半句已不再成立——桥里现在没有 `launch`，`orca-host.mjs` 表后改成了「刻意不包装 + 何时该加回来」。
> capability `agent:launch` 仍保留（`workspace.create{agent}` 与 `agent.resume` 都要它）。
> F-303 那半句不变，它仍是死通道。取证与决策见 `live-completeness-audit.md` §36。

## 2.13 波 E 真机批：M2 的 auto-accept 缺口闭合，F-101/F-103/F-401/F-402 首次真机取证（2026-12-08 14:02–14:09 +08）

代码基线 `7fe4a9f1`（无头权限旗标 + brief 并入 + 派生幂等键 + 变更概要归档），套件 23 文件 / 599 全绿。
执行方式：`orca plugin restart local.fleet-console` 让 worker 载入新码，再经
`orca plugin dev request local.fleet-console fleet.createTask|fleet.action --data '<json>'` 驱动，DB 直读
`%APPDATA%/orca/plugins-data/fleet-console/fleet.db`（只读）。

### 真缺口 A 已闭合：无头 run 真的提交了

T-18 的 worktree（`C:/Users/Admin/orca/workspaces/orca-fleet-console/agent-T-18`）里：

```
commit=4dc9557c69b1c93bc96e7c565ef5b55741353081
author=fleet-agent <fleet@local>
date=Tue Dec 8 14:03:04 2026 +0800
subject=test: headless permission flag
branch=fleet-agent/agent-T-18
```

这是 M2 验收「各自分支有提交」第一次由**无头底座自己写出来**的提交（§2.12 波 C 的对照证据是 agent 原话拒绝：
「需要你授权我才能改文件」）。差别只在 `HEADLESS_PERMISSION_MODE_DEFAULT = 'bypass_permissions'`
（`worker/host/orca-runner.mjs:101`，六档逐测记录见同文件 91–99 行）。

### F-401 / F-402 变更概要：wait_review 自动归档，正例与零例同时拿到

两条任务落到 `wait_review` 后，observer 轮询自己写出了 `change_summary` 事件（`run_id` 均 STAMPED）：

```
T-19 change_summary {"text":"变更概要：1 个提交 · 1 file changed, 1 insertion(+)（相对 feat/fleet-console）\n- test: headless flag live",
                    "commits":["test: headless flag live"],"commitCount":1,"diffStat":"1 file changed, 1 insertion(+)","base":"feat/fleet-console"}
T-20 change_summary {"text":"变更概要：0 个提交 · 无改动统计（相对 7fe4a9f1）","commits":[],"commitCount":0,"diffStat":null,"base":"7fe4a9f1"}
```

- **正例 T-19**：提交标题来自 `git log --pretty=%s --no-merges feat/fleet-console..HEAD`（两点区间，只算本分支），
  `diffStat` 与看板那行同源，说明 F-402 的 diffstat 通道在真机上取到了 `1 file changed, 1 insertion(+)`。
- **零例 T-20**：prompt 明写「不要提交」，agent 照做 → 概要如实写「0 个提交 · 无改动统计」。
  这条同时反证 §2.12 真缺口 A 的修法没有变成「无头 agent 无条件改仓库」：授权开了，指令仍然生效。
- 写一次即止：两条各只有一条 `change_summary`，冷却/去重逻辑（`change-summary.mjs:149`）在真机成立。

### F-601 run 归属：无头事件真机复验通过

T-18 时间线里 `launched` / `headless_output` ×2 / `headless_result` / `transition` 的 `run_id` 全部是
`5ec96822-18ec-457d-a5b5-8202d106000a`；T-19、T-20 的 `headless_result` 同样带 `run_id`（`isError:false`，
turns 3 / 2）。**波 C 的分布是 `headless_output` 0/22、`headless_result` 0/8 全 NULL**，这里第一次拿到盖章样本，
即 `fleet-scheduler.mjs` 把 `currentRunId(taskId)` 提到批外并透传 `{ runId }` 的修法在真机生效
（`fleet.why{runId}` 的按 run 过滤因此才有数据可筛）。

### F-101 brief 并入（真机）

`fleet.createTask{ briefPath: "D:/project/orca-fleet-console/tmp-e2e-brief.md" }` → T-20 的 `tasks.prompt` 尾：

```
e-brief.md ---\n# brief 波 E\n\n在仓库根目录创建文件 E2E-BRIEF.md，内容一行：fleet-e2e-wave-E。\n不要改动其它文件，不要提交。\n
```

brief 正文逐字并进、`--- brief: <路径> ---` 头点名路径，且**没有多余的尾空行**。派发前并入是必要的：
调度器只搬运 `TaskRow.prompt`，落库后再读 brief 就没有第二次机会。

### F-103 派生幂等键去重（真机）

同一份入参连投两次：第一次 `{taskId:"T-20"}`，第二次 `{taskId:"T-20","deduped":true}`；库里
`task_id='T-20'` 只有一行，`idempotency_key = task:4ff389b8eec3c8f48e0e6265f4b7c41a9dc536cb2cd663e0b0d5dcec48cf53b8`
（`task:` + 64 位散列），审计最新两条：

```
task.dedupe_hit {"taskId":"T-20","projectId":"741081f7-3047-43fa-b265-90af0fc830f1","idempotencyKey":"task:4ff389b8…","keySource":"identity"}
task.created    {"taskId":"T-20","projectId":"741081f7-…","agentKind":"qoder-cli","timeoutSec":600,"idempotencyKey":"task:4ff389b8…"}
```

命中键的第二次调用**没有再走 `store.createTask`**（零副作用），且 `task.created` 与 `task.dedupe_hit`
的键值一致；标题无 issue 引用时 `keySource=identity`。

### 顺带修掉的两个「子智能体断气留在树上」

- brief 并入多补一个 `\n`（`task-actions.mjs:635`），使 prompt 尾部出现文件本身没有的空行。
- 概要归档在 spawn 预算用尽处用 `break`，导致 `candidates` 少算一个（`change-summary.mjs:142` 改 `continue`）：
  6 个候选只报 5。观测口径应是「多少任务想要概要」，不是「本轮摸到几个」。

两处都由新增的 `worker/host/change-summary.test.mjs`（15 例）与 F-101 的 prompt 正则用例钉住。

## 2.14 波 F 真机批：folder 项目创建期即拒（决议 23 闭环）+ fork 点补录 base 上线（2026-12-08 14:18 +08）

代码基线 `94e22b08`，套件 23 文件 / **613 全绿**（波 E 的 599 → 决议 23 的 3 例 + fork 点补录的 8 例 + F-101 表单面 3 例）。
流程与前几批相同：`orca plugin restart local.fleet-console` 载入新码 → `orca plugin dev request … fleet.createTask|fleet.action --data` → 只读直连生产库取证。

### 负例真机回执：folder 型项目在创建期就被拦（决议 22a/23）

对 `97df4acf-f7d4-4c31-8d2d-49ec413ca567`（T-17 的成因，`acceptance` 目录，宿主 `workspace.list` 里 `kind:'folder'`）：

```
local.fleet-console answered fleet.createTask with action_failed:
fleet.createTask: 项目 "97df4acf-…" 的工作区是 folder 型，fleet 建不出 worktree
（宿主会回 "folder projects have no worktrees"）。请改用仓库型项目，或把该目录注册成仓库。
该项目的行数 1 (T-17 之前=1)
```

**行数为 1 是关键**：拒绝发生在落库之前，队列里没有多出一个注定 `launch_failed` 的任务——旧行为正是靠那条
失败去累计熔断计数（`circuitFailureLimit=3`）。判据保守性也在单测里分开钉住：同项目混合 folder + worktree
行放行、宿主 `workspace.list` 抛错或列不出该项目行时一律放行。

### F-101 表单面补齐（超时 / 回合上限 / 预算三个入口）

`editor/board.tsx` 的新建模态此前只有 标题 / prompt / brief / 项目 / 智能体，PRD 明写的「预算、超时」只能走请求面。
现在多了三个 `type=number`（`min=0`，预算 `step=0.1`），并且**留空即不发字段**——worker 侧空串按非法入参拒绝，
默认值必须由 worker 落，前端不虚填。D28 按 worker 事实订正了三入口文案：超时保持`（留空默认 1800）`；回合上限
改为`（无头留空默认 200，TUI 留空不限制）`、占位 200（无头 `DEFAULT_HEADLESS_MAX_TURNS=200`，TUI 不吃 maxTurns 旗标）；
预算改为`（仅记录，暂不拦截）`——`budget_usd` 全仓无执行者，USD 成本通道缺失见 `requirement-audit-1xx-3xx.md` F-303。
客户端与 worker 同一套口径（超时与回合上限要正整数、预算要正数），拦在前面省一次往返和一条失败审计。3 例
`board.test.tsx`：字段形状 + 留空不发、按类型发送、非法值行内报错且不发请求且改对后照常提交；文案与占位也在
「留空不发表单」一例里钉住。
**未做**：弹层本身没有真机截图——拦路的是**窗口状态**，不是面板类型：`--act` 要求 orca 窗口处于隐藏/最小化，
`--panel` 与 `--editor` 在窗口可见时撞的是同一条报错，所以 editor 路径并非结构性用不了 `--act`。补这一帧要的是一次
人工动作（人把 orca 窗口最小化后跑 `--editor acceptance/board.fleet --act`），不是插件改动。
（取证：真机 2026-12-09：--panel+press 与 --editor+key 同报窗口闸，--editor+press 先报形状。）

### fork 点补录 base：实现口径（决议 22b/24）

「不猜基线」的硬规则不动——这里没有任何 merge-base 考古。取的是**时序**：`host.workspace.create` 之后、
`host.terminal.create` 之前，`resolveWorkspaceMeta` 回查 `workspace.list` 的 `head`。此刻 agent 进程还没起，
worktree 里不可能有本任务的提交，所以 `head` 就是 fork 点的观测值。三条边界都写死了：

- 调用方显式给过 `base` → 永不覆盖（`launchHeadless` 已把它作为 `baseBranch` 交给宿主，行即权威）；
- 没给且读到 head → `setTaskWorktree` 落 `tasks.base`，`launched` payload 标 `baseSource:'head-at-create'`；
- 读不到 head（旧宿主/行缺失/脏值）→ 不写也不虚标来源，`baseSource` 键直接省略。

`base` 全空白（`'   '`）视同缺省，走同一条补录路径。`setTaskWorktree` 在 sqlite 版与内存兜底版
（`worker/main.mjs`，仅在 DB 打不开时启用）都收 `base` 列——后者最初会静默丢掉它，是对账时发现的越界点。

### T-21（不给 base 的真机任务）

`fleet.createTask` 只传 title/prompt/projectId(`741081f7-…`=orca-fleet-console)/agentKind/maxTurns/timeoutSec，
`approve` 后由调度器派发，验证目标：`tasks.base` 是否自动等于 fork 点、`fleet.diff` 是否出真补丁、
`wait_review` 后是否自动出现 `change_summary`（对照 §2.13 里 T-18 因 `base=null` 三项全空）。

### T-21 的结论：**fork 点补录在真机上是空转的**（单测绿不代表接通）

先说拿到的正面证据——T-21 又落了一次 M2 提交（第 3 枚），且时间线全类事件带章：

```
launched        run=STAMPED {"runId":"identity:wt2:local:a4a8cac4-…","paneKey":"term_6b31842b-…","sessionId":null,
                            "branch":"fleet-agent/agent-T-21","worktreeName":"agent-T-21","worktreePath":"C:/…/agent-T-21"}
headless_output run=STAMPED {"text":"Done. Created `fleet-evidence/base-probe.md` containing `base-probe`, staged it,
                            and committed as `331bc30a test: base probe` (1 file changed, 1 insertion). Working tree is clean."}
headless_result run=STAMPED {"isError":false,"turns":3,"sessionId":"6000788a-…"}
transition      run=STAMPED {"from":"running","to":"wait_review","reason":"agent_done","actor":"scheduler",…}
```

但 `tasks.base` 仍是 **null**，`launched` payload 里 **没有 `baseSource` 键**（既不写 `explicit` 也不写
`head-at-create`）。按 `fleet-scheduler.mjs` 的判定，唯一可能是 `result.head` 为空——即
`resolveWorkspaceMeta` 从宿主拿不到 `head`。根因在本插件自己的接口文档里就写着：`worker/host/orca-host.mjs:24`
记的 `workspace.list` 行形状是
`{ id, kind, name, project?, projectId?, path, branch, hostId, status? }`——**没有 `head` 这一列**。
「`worktree list` 行有 head」来自 orca CLI 的另一条读数，不是 worker 用的宿主 API。

所以：

- 决议 22(b)/24 的**实现半边已落（8 例单测 + `setTaskWorktree` 收 base + 两条 store 路径一致），但真机效果为零**；
  F-401 `change_summary` 与 F-402 真实 diff 依旧只在「调用方显式传 base」时成立（§2.13 的 T-19 就是显式传的）。
- 缺口从「没人记 fork 点」精确化为「**fork 点没有可读的来源**」。可选落地路径（都还没做）：
  ① launch 时若 `!task.base && meta.worktreePath`，在 `terminal.create` **之前**用已有的 execFile 直连模式读
  `git -C <worktree> rev-parse HEAD`（第 5 个直连点，复用 `allowLocalDirectGit` 闸门；时序上不猜、纯观测）；
  ② 走 WP4.3 那份上游增量 `d59434e7`（`workspace.create` 返回 path+branch）再谈 head；
  ③ 让 UI 在建任务时把「当前默认分支」显式填进 base 输入框（把缺省变成用户的决定而不是插件的猜测）。
- 教训（和前几批同一类）：**给 fake host 加一个字段就能让单测变绿的改动，必须紧跟一次真机回查**，
  否则「已修」只是树上的口径。这次靠 `baseSource` 键缺失暴露，等于自己埋的探针生效了。

## 2.15 波 G（2026-12-08 14:24–14:40）：fork 点兜底读数落地，决议 25 的缺口当场闭合

§2.14 判负之后，按候选 ① 实施：`worker/host/orca-runner.mjs` 新增导出 `readForkHead(worktreePath, {execFile, directGit, timeoutMs, maxBuffer})`，
`resolveWorkspaceMeta` 在宿主行没有 `head` 但有 `path` 时调它跑 `git rev-parse --verify HEAD`（cwd 收绝对路径、参数数组、
`windowsHide`，输出必须匹配 `^[0-9a-f]{7,40}$` 才认，闸门 `allowLocalDirectGit` 先于参数校验——**第 5 个 worker 直连 git 点**）。
调用点仍在 `terminal.create` 之前，所以取到的是 fork 点观测值而不是考古。提交 `43d64ad4`，新增 4 例（闸门关不 spawn /
脏路径不 spawn / git 报错与非 SHA 一律 null / 正常路径 argv 与 cwd 断言），套件 **23 文件 / 617 全绿**。

真机回执（T-22，`fleet.createTask` **不给 base**，项目 `741081f7-…`，agentKind `qoder`，maxTurns 8、timeoutSec 600）：

```
ROW status=running base=661efe8b9a6f1224ac54d5918c2823d24d65cb48 branch=fleet-agent/agent-T-22
EV launched run=STAMPED {"runId":"identity:wt2:local:2b4774f2-…","paneKey":"term_6d47636a-…",
   "branch":"fleet-agent/agent-T-22","worktreeName":"agent-T-22",
   "worktreePath":"C:/Users/Admin/orca/workspaces/orca-fleet-console/agent-T-22",
   "base":"661efe8b…","baseSource":"head-at-create"}        ← §2.14 里这个键根本不存在
$ orca plugin dev request local.fleet-console fleet.diff --data '{"taskId":"T-22","page":1}'
{ "pages": 1, "page": 1, "lines": 0, "patch": "" }          ← 不再回「不猜基线」的拒绝，是空补丁
```

`patch` 为空是如实反映（那时 worktree 还没提交），不是缺参失败——同一入口在 T-18 上给的是拒绝文案。
于是 F-401 `change_summary` / F-402 自动 diff 的「必须有显式 base」这条限制撤销。

顺带拿到 F-301（墙钟超时 + 自动续跑一次）的真机链条回执（同一任务；此处曾误记为 F-304/F-305）：

```
transition run=STAMPED {"from":"running","to":"paused","reason":"timeout","actor":"scheduler",
                       "detail":{"timeoutSec":600,"elapsedMs":601481}}
transition run=NULL     {"from":"paused","to":"queued","reason":"timeout_auto_resume",
                         "actor":"scheduler","detail":{"resumedCount":1}}
```

即 600s 硬超时按任务级 `timeoutSec` 生效（不是全局 1800），自动续跑只吃一次（`autoResumeMax=1`）。
派发排队 4 分钟不动的原因与 §2.14 同源：`projectLimit=3` 被 wait_review 占满，驳回 T-21 后立刻起——
`fleet.action reject` 要求 `{"taskId":"T-22"}`（文本键）而不是 `{"id":22}`，`fleet.createTask` 回的也是 `"T-22"`。

### 补记（14:45）：默认 base 的 diff 也拿到**非空真补丁**，fork 点经祖先校验

```
$ orca plugin dev request local.fleet-console fleet.diff --data '{"taskId":"T-22","page":1}'
{ "pages":1, "page":1, "lines":7,
  "patch":"diff --git a/fleet-evidence/forkhead.md b/fleet-evidence/forkhead.md
           new file mode 100644 … @@ -0,0 +1 @@ +fork-head-probe" }

$ git merge-base --is-ancestor 661efe8b9a6f… fleet-agent/agent-T-22   → 真（0）
$ git log --oneline 661efe8b9a6f…..fleet-agent/agent-T-22
6c1b2e3c test: fork head fallback
```

三条一起才说明问题：`base` 不只是「记上了」，而是**恰好等于分支的分叉点**（`diff` 出来的正是本任务那一枚提交，
不多不少），且默认 base 通道在任务还在 `running` 时就能出补丁。`6c1b2e3c` 是 M2 的第 4 枚真机提交。

**新观察到的一条限制（不算 bug，记在 F-205 名下）**：agent 已经提交完（14:39 前后就写了 `6c1b2e3c`），
但任务在 `running` 里赖了 6 分钟以上、`turns_total`/`diff_stat` 仍为 NULL——无头底座 B 的收口靠
`terminal.read` 里出现 `headless_result`，这次那枚 `type:result` 行一直没被读到（同一底座在 T-19/T-21 都正常收口）。
所以 `change_summary` 的自动归档只能等它进 `wait_review`；本轮没有拿到「默认 base + 自动 change_summary」的同框回执，
F-401 归档半边沿用 §2.13 的 T-19（显式 base）。下一批要么给这枚任务再等一轮超时，要么排查 `pollEvents`
对 `result` 行的到达性（`terminal.read` 只给最新 N 行，长跑后 `result` 可能被挤出窗口）。

> **波 I 订正（见 §2.16）**：这枚同框回执已由 T-24 拿到；「排查 `result` 行到达性 / 放大读窗」这条排查路线的前提
> 是错的（T-22/T-23 根本不是无头 kind），读窗已回退 800。

### 补记二（14:47）：超时自动续跑**另起一个 worktree**，旧分支的提交带不过来（F-301 × F-206 × F-102 交叉）

```
$ git worktree list | grep agent-T-2
…/agent-T-22      6c1b2e3c [fleet-agent/agent-T-22]      ← run 1
…/agent-T-22-2    9c48faee [fleet-agent/agent-T-22-2]    ← timeout_auto_resume 之后
$ git log --oneline 661efe8b..fleet-agent/agent-T-22-2
9c48faee test: fork head fallback                          ← 与 run 1 内容相同、SHA 不同
```

事件面同一任务出现两条 `launched`（`runId 2b4174f2…` → `8a2bba9b…`，paneKey 与 `worktreeName` 都换成了
`agent-T-22-2`）。机制上讲得通：底座 B 的 `runner.resume` 对无头任务是显式 throw（F-206），
所以 `timeout_auto_resume` 把任务退回 `queued` 之后，重新派发只能走 `workspace.create` 新建 worktree——
于是 (1) 同一任务留下两枚重复提交和两个分支，(2) 旧 worktree/分支不会被回收（F-405 只提示手动删），
(3) `setTaskWorktree` 覆盖 `tasks.branch`/`worktree_path`，run 1 的产物在看板上**失去入口**（数据没丢，分支还在，
但 UI 只指向 -2）。这不是「超时护栏坏」，恰好是护栏 + 无底座续跑能力缺失叠加出来的必然后果，
修法要先拍板：给 headless 任务记「同一 worktree 重跑」（复用 path/branch，续跑前先 `git reset --hard <base>`？——
会丢 run 1 的提交，需要用户同意），还是保留新 worktree 但在 `launch_failed`/重派时把旧分支名进 audit 与回收提示。
F-301 的验收口径因此补一条：自动续跑要能被事后审计区分（现在只能靠 `launched` 条数推断）。

护栏链的最后一环也拿到了（同一任务，14:50）：第二次超时不再续跑，直接落终态——

```
EV transition {"from":"running","to":"failed","reason":"timeout_final","actor":"scheduler",
               "detail":{"timeoutSec":600,"elapsedMs":604480}}
```

即 `autoResumeMax=1` 真的只吃一次：`timeout`（→ paused → 自动续跑）→ `timeout_final`（→ failed），
不会无限重派、也不会把名额永久占住（`ACTIVE_STATUSES` 里的 `running` 就此释放）。
`timeout` 与 `timeout_final` 都是独立事件 kind，事后可直接按 kind 区分首超与终超——决议 28 的「续跑须可审计区分」
这一半其实已经有数据，渲染那一半当时也差一口气：`board.tsx:279` 早就有 `auto_resumed: '自动续跑'` 这条文案，
但**没有任何代码发过 `auto_resumed` 事件 kind**（自动续跑只以 `transition.reason:'timeout_auto_resume'` 出现），
标签一直在等不到数据。已补 `enforceTimeouts` 在退回 `queued` 之后 `appendEvent(id,'auto_resumed',
{timeoutSec,elapsedMs,resumedCount})`，并给 F-305 用例加断言（该 kind 恰好一条、`resumedCount:1`）。

## 2.16 波 I（2026-12-08 19:17–19:19）：T-22/T-23 的「零输出」是 agentKind 写错，读窗假设被证伪并回退

§2.15 补记把 T-22「提交早落完、任务仍赖在 running」归因于无头收口失败，并据此把
`HEADLESS_READ_MAX_LINES` 从 800 放大到 2000。**这条归因是错的**，真凭据在生产库里：

```
tasks.agent_kind:  T-18/T-19/T-20/T-21 = 'qoder-cli'（四次都正常收口）
                   T-22/T-23            = 'qoder'    （零 headless_output / 零 headless_result）
orca-runner.mjs:   HEADLESS_AGENT_KINDS = ['qoder-cli']；isHeadlessAgentKind('qoder') === false
```

`pollEvents` 在遍历 running 任务时对非无头 kind 直接 `continue`（`orca-runner.mjs:612`），
所以 T-22/T-23 没有任何无头事件是**按设计**的行为，与读窗大小、折行缓冲、`type:result` 到达性都无关。
这两条任务是我建的时候把 `agentKind` 写成了 `qoder`（TUI 底座 A），不是产品缺陷。

订正后的归因：

- **T-22**：两轮都真的提交了（run 1 `6c1b2e3c`、run 2 `9c48faee`，内容相同、SHA 不同）。它赖在 `running`
  直到护栏超时，是因为底座 A 的收口依赖宿主 `agent.status.changed` 的 `done`，交互式 pane 不会自己收口，
  没有兜底判据——这是 TUI 收口口径的已知边界，与无头通道无关。
- **T-23**（`timeoutSec:300`）：两个 worktree 的 `git log` 都只有基线两条提交（`661efe8b` / `5cc1da98`），
  进程表里也没有它的 `qodercli` 进程——TUI agent 在 300s 内既没干活也没留下输出，**原因未取证**
  （TUI 默认权限档需要审批是最可能的一条，未验证，不写成结论）。

据此回退读窗：`HEADLESS_READ_MAX_LINES` 2000 → **800**（`orca-runner.mjs:132-138` 注释同步订正，
`orca-runner.test.mjs` 断言回到 `maxLines: 800`）。800 有 T-18~T-21 四次真机收口作证据，
2000 的前提（result 行被挤出读窗）从未被证实；无证据支撑的放大只会每轮多读旧行。全量套件 23 files / 619 passed。

顺带订正一条过期注释：`orca-runner.mjs` 原注释说「创建侧白名单未放行 `'qoder-cli'`」——
`worker/host/task-actions.mjs:61` 的 `CREATE_AGENT_KINDS` 已含 `'qoder-cli'`；缺省
`DEFAULT_CREATE_AGENT_KIND='qoder'`（TUI），**建无头任务必须显式传 `agentKind:'qoder-cli'`**。

### 正例 T-24：「不给 base + 自动 change_summary」同框回执（决议 29 ① 闭合）

`fleet.createTask {agentKind:'qoder-cli', maxTurns:6, timeoutSec:300, 不传 base}` → `approve` → 30 秒内收口：

```
launched        {"branch":"fleet-agent/agent-T-24","worktreeName":"agent-T-24",
                 "base":"661efe8b9a6f…","baseSource":"head-at-create"}
headless_output 1 条（agent 自述：已创建 fleet-evidence/headless-kind.md 并提交为 013c78c0）
headless_result {"isError":false,"turns":3,"sessionId":"fa63d811-8d17-4bab-a90f-4263efde703a"}
transition      {"from":"running","to":"wait_review","reason":"agent_done","actor":"scheduler"}
change_summary  {"commitCount":1,"commits":["chore: add fleet-evidence headless-kind marker"],
                 "diffStat":"1 file changed, 1 insertion(+)","base":"661efe8b9a6f…"}
```

worktree 侧 `git log --oneline` 在基线之上恰好一条任务提交 `013c78c0`；
`fleet.diff`（`--data '{"taskId":"T-24"}'`）回 7 行真补丁（`new file mode 100644` / `+headless-kind-ok`）；
`tasks.turns_total=3`。

结论：**F-401 的默认 base 路径全链路闭合**（fork 点补录 → 非空补丁 → 自动归档同框），
决议 29 ① 打勾；F-203 无头底座经 `fleet.createTask` 产品面可达，不需要直接写库。

### 补记（19:22）：F-404 的「驳回转 failed、保留分支」真机回执 + 一条新查出的结构性缺口

驳回一枚 `wait_review` 任务（T-18，`fleet.action {action:"reject", payload:{note}}`）：

```
transition   {"from":"wait_review","to":"failed","reason":"review_rejected","actor":"user","detail":{"note":"…"}}
audit        task.rejected {"taskId":"T-18","from":"wait_review","to":"failed","note":"…"}
tasks 行     status=failed、branch=fleet-agent/agent-T-18、worktree_path=…/agent-T-18（都保留）
recycle_hint {"text":"T-18 已结束（failed），其工作区 …/agent-T-18 可回收。…"}
```

⇒ F-404 验收里「驳回转 failed、保留分支」这半边成立（此前 archive 只有 createTask→approve，库里没有 `task.rejected`）。
顺带腾出一个项目名额（`SLOT_STATUSES = running + wait_review`，T-18 转 failed 后 orca 项目从 3 占用回到 2）。

**同一批查出的结构性缺口（未修，需先定契约）**：`shared/fleet-core.mjs:35` 允许 `failed → queued`
（注释写明「唯一的失败复用通道（带答复重跑）」），但 `worker/host/task-actions.mjs` 的动作表里
`resume`（`:888-892`）与 `answer` 都只接受 `paused`，**没有任何 action 能把 failed 任务重新入队**——
F-404 的「可带答复续跑」在产品面上不可达（不是缺真机证据，是缺入口）。契约要先拍板三件事：
① 答复文本怎么送达（追加进下一轮 prompt？注入旧 pane？headless 明确未开放 F-206）；
② 重试是否复用同一 worktree/分支（与决议 29 ② 同一个问题）；③ 重试是否计入 `resumed_count` / 熔断连败窗口。

## 2.17 波 J（2026-12-08 19:24–19:27）：F-106 拆单真机链闭合（observer 投影 + 门控 + 上游 done 后下游才派发）

**代码侧（本批）**：observer 新增导出 `taskDependsOn(row)`，把 store 行的 `depends_on` 投影成
`TaskView.dependsOn`（归一走 `shared/fleet-core.mjs` 的 `normalizeDependsOn`；行上没这一列时**字段整体缺省**，
不编造数据、不解析事件文本）。配套把 `editor/board-projection.mjs` 的 `dependencyIdsOf` 改成
**字段在就只认字段**（空数组 = 没有依赖，不再回退去猜 `dependency` 事件文本；只有字段缺省才走旧的文本兜底），
`editor/protocol.d.ts` 与两处过期注释同步订正。新增用例 5 条（observer 3 + main-wiring 1 + board-projection 1），
全量套件 **23 files / 624 passed**。

**真机链（T-25 父 / T-26 子，同项目同底座 B）**：

```
createTask T-25 {agentKind:'qoder-cli', maxTurns:4, timeoutSec:300}
createTask T-26 {…, dependsOn:["T-25"], parentTaskId:"T-25"}
→ events T-26: dependency {"text":"依赖 T-25","dependsOn":["T-25"]}
→ approve 两个；T-25 派发并跑到 wait_review（headless_result{isError:false,turns:3} + 自动 change_summary）
→ T-26 一直停在 queued（tasks 行 depends_on=["T-25"]、parent_task_id="T-25"，无 launched）
→ fleet.snapshot：T-25 dependsOn=[]（权威空）、T-26 dependsOn=["T-25"]；parentTaskId 两行都缺省
→ approve T-25（wait_review→done, reason:"review_approved"；audit pr.skipped：项目不在 fork+PR 映射里）
→ 下一个 tick T-26 才 launched → headless_result{isError:false,turns:4} → wait_review + 自动 change_summary
   （子任务提交 672027b6）
```

⇒ PRD F-106 的验收句「依赖满足才启动」拿到真机正例（此前 archive 里一条拆单样本都没有）。
余项两条，**不影响验收句**：新建模态仍不给 `dependsOn` / `parentTaskId` 输入（拆单只能走 `fleet.createTask`），
`parentTaskId`（血缘标签）observer 仍未投影。

## 2.18 首屏渲染计时口径修订（D30：后台挂载样本不入账，2026-12-09）

**真机样本（生产库 audit，kind=`board.metric`）**：id 805/806 在 2026-12-08T16:06:34.918Z/.919Z 落的是
`first-frame-ms=46760`、`first-data-frame-ms=46761`；紧接着 id 807/808 在 16:06:35.628Z 落的是
`first-frame-ms=461`、`first-data-frame-ms=462`。同一份代码、同一台机器，**两个数量级差 100 倍**。

**根因判定**：46760/46761 那一次是面板在不可见（后台/被节流）时挂载的——`requestAnimationFrame`
在隐藏文档里不排帧，「下一帧」回调一直等到文档重新可见才回来，于是从挂载起点掐出来的毫秒数
量到的是后台停留时长，而非渲染时长；461/462 那一次是正常可见挂载。这两个数看起来完全合法
（正数、有限、能过 worker 校验），旧实现下没有任何一道闸能把它们区分开。

**修复后口径（editor 侧丢弃）**：`editor/board.tsx` 的 `reportMetricOnNextFrame` 在落地前检查可见性——
挂载时已在后台，或从挂载到回调的计时窗口内任一时刻出现过 `document.visibilityState === 'hidden'`
（经 `visibilitychange` 记录），该样本直接丢弃：不写 `window.__fleetBoard*`、不发 `fleet.reportMetric`，
只在控制台留一条 `[fleet-board] <name>=discarded:document-hidden-during-measurement` 痕迹。之所以不只
看「回调当下的 `document.hidden`」：真机那次回调落地时文档已转回可见，单看当下会漏判。
由此，§2.11 与 §2.12 里 442–516 ms 那组（可见态挂载）与本次 461/462 同类，均为可信的渲染半边读数；
46760 一类不再入账。

**引用纪律**：今后引用「首屏 < 1s」的渲染半边数字时，必须同时说明该样本是否在可见态采集
（本次修复后默认只有可见样本会入账，`discarded` 痕迹即后台挂载被丢弃的证据）。
