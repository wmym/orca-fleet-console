# 波 K / 波 L 取证补记（F-404 × F-206 × F-306 续跑链 + 呈现面真机）

日期：2026-12-08。基线：全量套件 **23 文件 / 654 用例全绿**（波 J 结束时 624 → scheduler 侧 +16、task-actions 侧 +9、orca-runner 侧 +5、本次 board 卡动作 +1，见下）。生产库 `%APPDATA%/orca/plugins-data/fleet-console/fleet.db`（只读）。

## 1. 波 K：呈现面真机（`orca plugin shot`，无需人工点 UI）

| 需求                  | 工件                                                                                                                  | 同帧可见的事实                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F-505                 | 真机截图（原 `acceptance/shot-waveK-statusbar-dark.png` / `-light.png` 已随回退提交 243928b8 撤除，此处仅留文字记述） | `运行中 6 / 名额 8` + 琥珀 `⚠ 待审 6 · 需你 1`，与库里 `wait_review 6 / paused 1 / running 0` 逐字对得上；名额 8 = min(globalCap 8, Σ项目 limit)                                                                                                                                                                                                                                                                                |
| F-502                 | 真机截图（原 `acceptance/shot-waveK-drawer.png` / `-drawer-focus.png` 已随回退提交 243928b8 撤除，此处仅留文字记述）  | 抽屉四块同框：统计格 `39:20 / 3 turns / — tokens / 1 file 改动`、事件流（`变更概要…提交为 013c78c0` → `transition: agent_done` → `headless_result` → `headless_output` → `已启动` → `approved`）、决策链、**DIFF 区真补丁** `diff --git a/fleet-evidence/headless-kind.md` + `new file mode 100644` + `index 0000000..1a97ff2d` + 分页 `第 1/1 页`；头部 `base 661efe8b…48` 与 `待审 / qoder-cli / fleet-agent/agent-T-24` chip |
| F-501 / F-101 / F-102 | 真机截图（原 `acceptance/shot-waveK-newtask.png` 已随回退提交 243928b8 撤除，此处仅留文字记述）                       | 新建模态：标题、**brief（任务描述）输入**、底座选择器显示 `QoderCli`                                                                                                                                                                                                                                                                                                                                                            |
| F-106 / F-401         | 同上 board 帧                                                                                                         | 卡片 `依赖 1` 徽标、`change_summary` 与 base 在真卡上可见                                                                                                                                                                                                                                                                                                                                                                       |
| F-503                 | —                                                                                                                     | 「聚焦终端」点击落地（`acted:3, copy:true, errors:[]`），但库里 **没有** focus 相关 audit/intervention 行 → 该动作的「可见结果」仍是宿主切标签页（视觉外不可机读），**不判闭环**                                                                                                                                                                                                                                                |

订正一条旧判断：波 J 曾记「`shot --act` 对 editor 面板不可用、F-502 需一次人工 UI」——**错**在归因：拦路的是**窗口状态**，不是面板类型。`--editor` 下 `--act` 是真输入，抽屉、翻页、模态都能脚本化取证（上表 F-502 那一帧就是这么出的）；但窗口可见时 `--panel` 与 `--editor` 撞的是同一条「需窗口隐藏/最小化」，要补的帧得人先把 orca 窗口最小化再跑一次。**校验顺序按目标分叉**：`--editor` 先校验动作形状（只认 click/drag/key，窗口闸在后）、`--panel` 先撞窗口闸，因此「press 在 editor 上被判非法」不能推广成全局非法形状，反过来也不能写成「editor 不支持 `--act`」（取证：真机 2026-12-09：--panel+press 与 --editor+key 同报窗口闸，--editor+press 先报形状）。

## 2. 波 L：failed 人工重试入口（三处代码 + 一条真机回执）

契约（三层同源）：`fleet.action answer|resume` 在 `failed` 上做 `failed → queued`，reason `resumed_by_user`，答复正文进 `transition.payload.detail.text`（**不注入终端**——进程已退，sendText 会静默丢失，看板却显示「已答复」）；调度器 `planResumeDispatch` 读「最后一条入队 transition 的 reason ∈ `RESUME_QUEUE_REASONS`」+「最后一条 `launched` 带非空 sessionId」，命中即 `runner.resume`；无头底座 `runner.resume` 用 `qodercli --print --output-format stream-json --permission-mode … --max-turns … --resume "<sessionId>" "<新 prompt>"` 在**同一 workspace（同一 worktree）**里新开终端，绝不 `workspace.create`。

真机回执（T-18，`failed` / `qoder-cli` / branch `fleet-agent/agent-T-18` / worktree 保留）：

```
ev  157 transition {"from":"failed","to":"queued","reason":"resumed_by_user","actor":"user",
                   "detail":{"from":"failed","text":"…新建 fleet-evidence/resume-T18.md…"}}
au  111 task.answered {"taskId":"T-18","from":"failed","to":"queued","textLength":59,"resumedCount":1}
iv   39 answer {"text":"…","from":"failed","to":"queued"}
tasks: resumed_count 0 → 1，branch / worktree_path 未变
```

`resumed_count` 口径（一处需要拍板的取舍）：人工重试**计入** `resumed_count`，而它同时是 F-301 自动续跑预算（`resumedCount < autoResumeMax`，默认 1）。后果——人工重试过一次的任务再超时就直接 `timeout_final`，不再享那次自动续跑。本轮按此实现（F-404 验收要能看出「第几轮」），代价写在 `fleet-scheduler.mjs:781-784` 注释；若要拆成两列（`resume_count` vs `auto_resume_count`）是 schema + 协议 + 呈现三处改动，未擅自做。

## 3. 波 L 未闭环的两寸（如实保留）

1. **`--resume` 那一跳没有真机回执**。T-18 的旧 `launched` 里 `sessionId: null`（补录逻辑之前的数据），所以它不满足续跑判据；本轮证明的是「入口 + 入队 + 计数 + 记账」这半边。`captureHeadlessSessionId`（`fleet-scheduler.mjs:390-427`，照 `main.mjs:134-157` 的 TUI 做法把 `headless_result.sessionId` 并成一条新 `launched`，runId 沿用保 F-601 归属）单测已钉 5 条，真机要等一轮新的无头任务跑完才有 sessionId 落进时间线。
2. **派发没往前走，原因是槽位口径而非缺陷**：T-18 入队后约 4 分钟仍是 `queued`，且没有 `launch_failed` / `resume_fallback_launch` 审计。该项目此刻有 6 个 `wait_review`，而 `SLOT_STATUSES = ['running','wait_review']` 把待审算作占槽，项目 `limit=3` 已满 → 队列本就不该前进。这同时是 F-201/F-301 槽位 accounting 的旁证。**取证顺序提醒**：要跑完这条链得先清待审（通过/驳回），且「驳回 → 不回收 → 重试」，中间不能执行 `fleet.cleanup`，否则会在已删目录上 `workspace.create` 撞 `launch_failed`。

## 4. hook 侧真机探针（`orca plugin dev hook`，走真 worker 的 `orca.hooks.on` 链）

- `agent.tool.before` + `{"tool":"Bash","input":{"command":"git push --force origin main"}}`，`workspaceId` 分别取 null 与真实 `identity:wt2:local:8b1e…` → 决策都是 `{"kind":"continue"}`。**判读**：deny 分支要求该 workspace 正被一个 fleet 任务持有（时间线 `launched.runId` 命中 + 任务处于受管状态），探针用的 workspace 属于 `wait_review` 的 T-26，不属于受管终端，所以放行是设计内行为，**不能当作 F-304 的反证**；也不能当作已证——真 `deny` 回执要在有 running 任务时取。
- `workspace.create.before` 的事件形状宿主校验更严（`--data is not a valid workspace.create.before event.`），F-305 的归一化只能继续靠 `fleet-hooks.test.mjs` 的纯函数 + 处理器用例。
- **宿主边界不变**（源码级）：`src/main/agent-hooks/tool-events/agent-tool-plugin-hooks.ts:51-55` 只有 `source==='claude'` 且带决策头才消费 `{deny}`；Qoder 侧以 `source:'qoder'`/`'qoder-cn'` 上报（`src/main/qoder/hook-service.ts:28,41`），插件的 `{deny}` 被宿主丢弃、只作观察。所以 F-304 的「拦得住」在 Qoder 底座上是**宿主能力缺口**，不是插件缺陷。

## 5. 本轮新增/改动的代码位

- `worker/host/task-actions.mjs`：`:890-905` 新增 `bumpResumedForHumanRetry`；`:907-941` `resumeTask` 门禁放开到 `paused|failed`；`:943-1018` `injectOrAnswer` 新增 failed 分支（不 sendText、`detail.text`、记账带 from/to）。
- `worker/scheduler/fleet-scheduler.mjs`：`:168-212` `planResumeDispatch` 多返回 `text`；`:390-427` `captureHeadlessSessionId`；`:758-791` `resumeClaimed` 按契约形状调 `runner.resume`（缺 text 不带键）；`:787` resume 成功后 `bumpResumedCount` + audit 带 `resumedCount`。
- `worker/host/orca-runner.mjs`：`:173-201` `buildHeadlessCommand` 支持 `resumeSessionId`；`:566-603` 无头 `resume`（三条 fail-loud 守卫全在宿主调用之前）。
- `editor/board.tsx:385-411`：`failed` 卡新增「重试」(`resume`) 与「带答复重试」(`answer`，只开抽屉) —— 波 L 之前后端门已开但 UI 无入口；配套用例 `board.test.tsx`「failed 卡：…」。
- 已知次一级风险（内存兜底 store）：`main.mjs:811` 的 `transitionTask` 落事件时不带 `detail`，sqlite 打不开降级到内存 store 时 `detail.text` 读不到，答复会被静默吞回普通重派。真机降级场景需在启动日志里核对。

## 6. 波 L 收官：`--resume` 与熔断的真机回执（2026-12-08 12:08–12:12Z，生产 worker）

前置：项目 `741081f7` 的三个待审占满 `projectLimit=3`，先处置 T-19（approve→done）与 T-24/T-26（reject→failed）释放槽位——**这一步本身就复验了 F-201/F-301 的槽位 accounting**。

### 6.1 F-206 × F-404：带答复续跑复用同一会话与同一 worktree（T-18）

```
ev 163 launched   {"runId":"identity:wt2:local:7679e2fb-…","paneKey":"term_78fffc66-…",
                  "sessionId":"8318a24c-172b-41b1-9b9d-064a071f8bf7"}   ← captureHeadlessSessionId 真机产物
ev 166 transition wait_review → failed  (reason review_rejected)
ev 168 transition failed → queued       (reason resumed_by_user, detail.text = 第二轮指令)
ev 169 launched   {"runId":"identity:wt2:local:7679e2fb-…",   ← 同一 workspace = 同一 worktree
                  "paneKey":"term_a6aebad2-…",               ← 新终端
                  "sessionId":"8318a24c-172b-41b1-9b9d-064a071f8bf7"}  ← 会话号不变
ev 170 headless_output 「Round 2 完成。新增 fleet-evidence/resume-round2.md … 提交 b58beb46」  ← 答复真送达
ev 171 headless_result {"isError":false,"turns":2,"sessionId":"8318a24c-…"}                    ← 仍是同一会话
ev 172 transition running → wait_review (agent_done)
au 117 resume {"taskId":"T-18","runId":"identity:wt2:local:7679e2fb-…","sessionId":"8318a24c-…","resumedCount":…}
tasks: resumed_count 1 → 3，branch fleet-agent/agent-T-18-2 与 worktree_path 全程未变
```

判读：无头底座的 `--resume` 生效由三条独立事实交叉钉死——`runId` 不变（没开新 worktree）、`paneKey` 变化（新终端而非复用已退出的）、`sessionId` 在 `launched` 与随后的 `headless_result` 里逐字相同（接回同一会话，且第二轮输出证明它读到了新指令）。F-206 与 F-404 由此双双闭环，第 3 节的两寸缺口中第 1 寸作废。

### 6.2 F-306：熔断真机可达（新夹具 T-27，bogus base）

```
ev 178/180/182 transition running → failed  reason launch_failed（宿主 workspace.create 拒绝）
ev 179/181     transition failed  → queued reason resumed_by_user（fleet.action resume）
ev 183 circuit_open {"streak":3,"limit":3,"lastReason":"launch_failed",
                    "reason":"派发失败 3 次：熔断转人工，最后一次: launch_failed"}
au 122/124/126 launch_failed ｜ au 123/125 task.resumed {resumedCount:1,2} ｜ au 127 circuit_open
iv 47/48 resume ｜ iv 49 needs_you {"reason":"circuit_open","streak":3,"limit":3}
```

判读：`countConsecutiveFailures` 只数进入 failed 且 reason ∈ `CIRCUIT_FAILURE_REASONS` 的迁移，人工重试入队不清零，故三轮即触发；`circuit_open` 同时落事件、审计与 `needs_you` 干预三项。此前「库里永无 circuit_open，F-306 算术上不可达」的判定随 `failed→queued` 入口开通而解除，**F-306 闭环**。

### 6.3 波 L 未取到的（继续留部分）

- ~~F-304 的 deny 回执仍未 observed~~ → **已取到（12:14Z，T-28 running 窗口）**：`decision.kind:"deny"` + 命中模式与「请人工接管终端」提示；同窗口 `git status` 放行、非 fleet 终端放行。归因失败的前一次探针确因任务已离开 running。仍不可证的只有端到端拦截（宿主对 Qoder 丢弃 `{deny}`，§4）。
- F-503 聚焦的可见结果、F-507 通知实录、F-402 大 diff 样本与计时、F-305 的合法 hook 载荷形状（宿主校验拒绝了我构造的 `{"kind":"worktree",…}`，报 `invalid_argument`，需按 `plugin-hook-payloads.ts` 补必填字段再打）。

## 7. 行级改判（供两份对账表同步）

- `requirement-audit-1xx-3xx.md`：**F-206 部分 → 闭环**（§6.1）、**F-304 部分 → 闭环**（§8 前的 deny 探针）、**F-306 部分 → 闭环**（§6.2）；计数 已闭环 10 / 部分 8 → **已闭环 13 / 部分 5**。F-302 补一句：无头侧 `turns_total` 跨轮累计到 7（首轮 2 + 二轮 3 + 三轮 2，与 `headless_result.turns` 吻合），TUI 计数仍无真机。
- `requirement-audit-4xx-6xx.md`：**F-404 部分 → 闭环**（§6.1，入口 + 复用会话 + 计数三项齐）；计数 已闭环 9 / 部分 9 → **已闭环 10 / 部分 8**。F-503 补：failed 卡的「重试 / 带答复重试」入口已在 `board.tsx:385-411` 开通并有用例（654 基线里的 +1）。F-504 的「面板真机出图缺」这一寸由 §8 补掉，字面项 `whenHidden:"keep"` 仍属宿主不支持，保持部分。
- `requirement-audit-4xx-6xx.md`（续）：**F-507 部分 → 闭环**（§9，`audit.kind='notify.sent'` 57 条真机回执 + 2 条新用例）；计数 已闭环 10 / 部分 8 → **已闭环 11 / 部分 7**。

## 8. 整窗截图的意外收获（12:17Z，dark；原 `acceptance/shot-waveL-notify-circuit.png` 已随回退提交 243928b8 撤除，以下为文字记述）

`orca plugin shot local.fleet-console --window --theme dark` 一帧同时到手：

- **F-504 右栏迷你面板真机出图**（此前只有单测，§2.1 的 shot-panel.png 是 M0 占位）：chip 行 `需要你 1 / 待审 4 / 运行中 1 / 排队 5`、`运行中 5 / 名额 8（受全局上限约束）`、逐条任务带状态与分支（`T-18 live-permflag-2 待审 · 8m · fleet-agent/agent-T-18-2`、`T-28 deny 取证：保持 running 运行中 · 2m`）、`另有 22 条，见作战地图`、琥珀 `13 个已结束任务的 worktree 待回收`、按钮 `打开作战地图` / `回收提示`、右上 `已重新加载`。数字与同刻库计数逐项对得上（running 1 + wait_review 4 = 占用 5，排队 5）。
- **F-505 状态栏第三次对账**：底部 `运行中 5 / 名额 8` + 琥珀 `⚠ 待审 4 · 需你 1`，与迷你面板同帧互证。
- 宿主左栏 `agent-T-1` 工作区带 `需要你` 徽标与红点——插件写的工作区标记在真机可见。
- **F-507 通知 toast 抓帧这条路结构性不通**：`needs_you`（iv 49）发生在 12:12Z，shot 在 12:17Z，宿主 toast 早已消失；而 CLI 侧无法「迁移后立刻出图」——`shot --window` 不接受 `--act`（宿主直接报 `--act is not for a --window shot`），`--editor --act` 默认 `copy:true` 走临时面板副本、事件不进生产 worker。本项改由 §9 的机读回执闭环。
- 附带：第二个 bogus-base 夹具 T-29 只跑到第 1 次 `launch_failed`（ev 213）——循环里的 heredoc 转义把空判定当成命中提前 break，不影响 F-306 结论（T-27 已三连败开熔断）。

## 9. F-507 的机读回执（补做，12:22–12:23Z）

既然 toast 视觉帧拿不到，就把「宿主到底收没收到通知」变成库里可查的一行。改动三处，与 F-406 的审计口径同构：

- `worker/surface/notifications.mjs:92` 多收一个依赖 `onSent`；`:119-135` 接住宿主 `notifications.show` 的返回值，把 `{delivered:boolean}`（非布尔一律记 `null`）与异常路径的 `{delivered:null, error:"…"}`（截 300 字）回调出去；`:98-105` 的 `report()` 自身吞错——记账挂了不许把通知链路搞崩。
- `worker/main.mjs:537-551` 把它接到 `store.appendAudit('notify.sent', info)`。
- `worker/surface/notifications.test.mjs` 加两例（`656` 基线里的 `+2`）：`:63-82` 钉 `delivered` 的 true / 非布尔 / 抛错三种记账，`:84-93` 钉 `onSent` 自己抛错时通知照发、去重照常。

真机（`%APPDATA%/orca/plugins-data/fleet-console/fleet.db`，只读副本查询）：

```
select id,kind,detail,at from audit where kind='notify.sent' → 57 行（au 140–196）
kinds: failed 39 / wait_review 15 / needs_you 3
delivered: true ×57；error 分支 0 条
window: 2026-12-08T12:22:45.226Z → 12:23:10.877Z
detail 原文（码点核对）: {"kind":"failed","title":"Fleet：T-29 失败","delivered":true}
```

这批 57 条是 `dev reload + enable --approve + restart` 之后 worker 首帧 poll 的重放——内存去重表随进程清零，于是把当时仍处于告警态的历史任务各推了一次。这恰好把 §8 里那条「worker 重启会重推」的口径从推断变成了实录，也一次覆盖了全部三类事件。`error` 分支本机零条（capability 已批、宿主没拒），只有单测覆盖，如实记。

**F-507 → 闭环**：三类触发、每任务每类一次去重、失败静默、机读回执四项齐；缺的只是「肉眼看到 toast」这一寸视觉证据，属宿主 CLI 能力边界（见本节前两条），不是插件缺漏。

## 10. 波 M（12:28–12:41Z）：机读回执反过来咬了一口——去重缺陷的真机发现与修复

§9 的机读回执一落地，第一件事就抓出了**上一节写进文档的「口径」其实是缺陷**。

### 10.1 F-507 去重失效（缺陷 → 修复 → 复验）

把 `notify.sent` 按标题聚合后（生产库，12:34Z）：**307 条 / 21 个不同标题 / 每个恰好 16 次**，按秒分桶是**每 20 秒稳定 19 条**（12:31:22、12:31:30、12:31:50、12:32:00、12:32:20、12:32:40、12:33:00、12:33:20…），12:26:39 与 12:26:58 两个桶甚至是 38 条（两套实例并存各推一轮）。

- 结论：`createNotificationSync` 的内存 Set **在真机上活不过一个 poll**。`activate()`（`worker/main.mjs:441`）随宿主唤醒/回收重复执行，每次新建 notifier → 新 Set → 首帧把全部告警态任务重推一遍。用户侧体验是**每 20 秒十几条桌面 toast 刷屏**。
- 所以 §9 与 `notifications.mjs:17-20` 原先那句「worker 重启后重放一轮是可接受口径」的取舍**被证伪**：它不是「重启重放」，而是「持续重放」。
- 修法：去重表落 KV。`notifications.mjs` 新增 `NOTIFY_SEEN_KV_KEY='notify.seen'` / `NOTIFY_SEEN_MAX=500` 与 `persist:{load,save}` 依赖——首次 `check` 异步 load 一次并合并，**只在真发出通知时** save 一次（写操作的上界等于通知条数，不是每 poll 都写，正是原注释担心的反面），表长超限截断保留最新；load 抛错退回内存语义（宁可多推不可不推），`persist` 形状不对视同缺省。`main.mjs:550-560` 接 `store.kvGet/kvSet`，内存兜底 store 没有 kv 方法时传 `null`。
- 新增 4 个用例（跨实例去重 / 未发出帧不写 KV / persist 坏掉退回内存 / 表长封顶），本文件 14 用例，全套 **23 文件 / 660 通过**。
- 真机复验（12:36:52Z reload + enable --approve + restart 后）：`kv` 表 `notify.seen` 落 **20 个 key**（`T-30:failed`、`T-29:failed`、`T-28:wait_review`、`T-27:failed`…），此后 **80 秒窗口内 `notify.sent` 新增 0 条**——修复前是每 20 秒 19 条。累计行数从 307 停在 427（427 那批是重载瞬间新旧实例各自的一次性重放）。

### 10.2 F-305 分支/base 归因（钩子决策真机四条对照）

`dev hook workspace.create.before` 的 payload 必须按宿主的 `workspaceCreateBeforeHookPayloadSchema`（`src/shared/plugins/events/plugin-hook-payloads.ts:40-51`，必填 `kind`/`projectId`/`name`）——此前 `invalid_argument` 就是缺 `projectId`/`name`。四条实验：

| 输入                                                           | 输出 `decision`                                                                      |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `name:"agent-T-28"` + `branch:"wrong-branch"` + `base:"0000…"` | `continue`，event 被改写成 `branch:"fleet-agent/agent-T-28"`、`base:"661efe8b9a6f…"` |
| 同 name，branch/base 已正确                                    | `continue`，逐字原样（无多余改写）                                                   |
| `name:"my-own-worktree"`（非 `agent-` 前缀）                   | `continue`，`branch:"whatever"`、`base:"abc"` 未被触碰                               |
| `kind:"folder"`                                                | `continue`，原样                                                                     |

「用户手动建 worktree 不受影响」第一次拿到对照证据；`fleet-agent/agent-<id>` 这个命名形状也第一次能归因到本钩子而不是 `task-actions.mjs` 的硬编码。**未证的一寸**：宿主是否真把改写后的 `branch`/`base` 用于建 worktree（`mutable` 通道的采信端没验，与 F-304 的 `deny` 采信同属宿主侧）。

### 10.3 F-402 大 diff 真机样本与计时

T-26 worktree 打 364,033 字节样本文件（提交 `9db297fa`）→ `git diff base...HEAD` 4003 insertions → `fleet.diff` 实测 `pages:6`、各页 `65475/65519/65519/65519/65519/36873` 字节（全 ≤64KiB）、页边界逐行连续、聚合 401,297 字节、单页 0.45–0.50s、6 页 2.79s、`page:7` 夹到末页。地图抽屉的**多页**帧没补上：12:39 的 `--act` 点击落在排队 lane 的 T-15 卡（当时的整窗截图可见该抽屉无 DIFF 区；原截图路径已随回退提交 243928b8 撤除），多页控件渲染仍只有单测 `board.test.tsx:920`。

### 10.4 TUI 夹具 T-30：F-302 / F-303 的入口缺口定位

为给 TUI 的 hooks 计数与 token 通道打开采样窗口，派了 `agentKind:'qoder'`、`maxTurns:4` 的 T-30：12:31:21 批准 → running → **12:33:30 `launch_lost {elapsedMs:123278, graceMs:120000}` → failed**。库里留下的形状很关键：时间线**只有两条 transition、没有 `launched` 事件**，`tasks.worktree_name/branch/base` 全 NULL，只有 `runs.run_id=cd8876b3-…` 一行且 `turns/tokens` 均 NULL。

而 `pollUsage` 反查 workspace 用的正是 `launched.payload.runId`（`orca-runner.mjs:737`），F-302 的 hooks 计数也靠 `launched` 的 `paneKey/runId` 归属终端（`fleet-hooks.mjs:192-212`）——**TUI 侧缺 `launched` 记账，两条验收同时失去入口**。这解释了此前所有 TUI 任务（T-1/T-2/T-22/T-23）`turns_total`/`tokens_total` 全 NULL：不是「采到 0」，是根本没有采样窗口。列为 TUI 侧首要待修项（本波未修：涉及 `launch` 与 `launched` 的写入时机与 grace 判定，属数据面而非展示面）。

### 10.5 计数与基线

- `requirement-audit-1xx-3xx.md`：**F-305 部分 → 闭环**（§10.2）；计数 已闭环 13 / 部分 5 → **已闭环 14 / 部分 4**。F-303 补 §10.4 的入口缺口定性。
- `requirement-audit-4xx-6xx.md`：**F-402 部分 → 闭环**（§10.3）；F-507 保持闭环但结论改写为「缺陷由真机发现并修复」（§10.1）；计数 已闭环 11 / 部分 7 → **已闭环 12 / 部分 6**。
- 套件基线：23 文件 / **660** 用例全绿。

## 11. 波 N（12:44–13:00Z）：把 §10.4 的入口缺口补平，两条通道各自的真实边界才露出来

### 11.1 T-31 全时间线（生产库 `events` 原样）

| ev  | 时刻     | kind         | 要点                                                                                                                                                                                                                             |
| --- | -------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 233 | 12:44:01 | transition   | `pending_approval → queued`（reason approved，人工批）                                                                                                                                                                           |
| 234 | 12:44:14 | launched     | `runId identity:wt2:local:46f0f342-…`、`paneKey term_d752acfe-…`、branch `fleet-agent/agent-T-31`、worktree `agent-T-31`、`base 661efe8b`                                                                                        |
| 235 | 12:54:05 | timeout      | `timeoutSec 600 / elapsedMs 601436`                                                                                                                                                                                              |
| 236 | 12:54:05 | transition   | `running → paused`（reason timeout）                                                                                                                                                                                             |
| 237 | 12:54:05 | transition   | `paused → queued`（reason timeout_auto_resume，`resumedCount 1`）                                                                                                                                                                |
| 238 | 12:54:05 | auto_resumed | 与 236/237 同一毫秒                                                                                                                                                                                                              |
| 239 | 12:54:15 | launched     | 第二轮：新 `runId …f2f306e1-…`、新 `paneKey term_2ef900dc-…`、分支改名 `fleet-agent/agent-T-31-2`，**worktree 名仍是 `agent-T-31`**（宿主复用，与 `orca-runner.mjs` 文件头「同名冲突会加 `-N` 后缀、每次 launch 都要回查」一致） |
| 241 | 12:57:35 | transition   | `running → paused`（reason paused_by_user，`fleet.action pause`）                                                                                                                                                                |

同一时刻 `daemon.log` 打出 `session-exited {code:1, cause:"operator_close"}` + `session-killed` 打在 `agent-T-31-2` 上 ⇒ **pause 真把终端关了**，不是只改库。第二轮的 worktree 里另有提交 `a22c35c7`。

### 11.2 F-302：入口补平后计数仍为 0 ⇒ agent 侧不投递 hook

T-31 有 `launched`（归属条件齐备），agent 真的写文件并提交了 `96bb6d78`（`git -C …/agent-T-31 log`，工作树干净），但 `turns_total` 到收口仍是 NULL，audit 无 `turn_limit_deny`，时间线无 `reason=turn_limit`。§10.4 的「没有采样窗口」解释到此失效——剩下唯一解释是 **qoder TUI 不把 `agent.tool.before` 投给插件**。旁证：`%APPDATA%/orca/logs/main.trace.ndjson`（2.7MB）里 `agent.tool.before` 出现 0 次，但同一文件连**确定发生过**的 `workspace.create.before` 也是 0 次 ⇒ 这份 trace 根本不记 hook 通道，不能拿它当证据，只有上面的「工具真跑了 + 计数为 0」成立。

### 11.3 F-303：`totalTokens` 恒 0 来自 Qoder CLI 自己的 usage 写法

audit 里 `usage.tui_unavailable` **0 条**（全库 audit kind 普查：notify.sent 428 / task.approved 36 / task.created 31 / launch 26 / observer.poll_error 9 / launch_failed 7 / …），说明 `pollUsage` 没抛不可用，是求和后 `tokens > 0` 不成立被跳过（`orca-runner.mjs:746`）。读宿主会话落盘文件 `C:/Users/Admin/.qoder/projects/C--Users-Admin-orca-workspaces-orca-fleet-console-agent-T-31/881bb754-eac8-4fda-a098-72ba842e6acc.jsonl`：61 行、有 assistant 消息，`message.usage` 逐字 `{"input_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0,…}`。orca 侧 qoder 解析器复用 claude 的（`src/main/ai-vault/scanners/qoder/session-scanner-qoder-parser.ts:37-58`）⇒ 入账链路没问题，是**上游数据恒 0**。

### 11.4 对照组（会记账的 TUI agent）在本机不可得

`fleet.createTask` 带 `agentKind:'claude-code'` 两次：T-32（12:56:47 批准 → 12:57:35 failed）、T-33（12:58:10 批准 → 12:58:14 failed），事件都是 `running → failed {reason: launch_failed, message: host call "workspace.create" 失败 [action_failed]: Orca could not complete this action}`。判定它发生在建 worktree 之前：`daemon.log` 中 `agent-T-32`/`agent-T-33`/`claude` 字样各 0 次，`git worktree list` 16 条 `agent-T-*` 里没有 32/33，`tasks.worktree_name/branch` 均 NULL。插件的 `AGENT_KIND_ALIASES`（`orca-runner.mjs:61`）把 `claude-code → claude`，id 校验能过（否则宿主报 `invalid_params` 而非 `action_failed`），拒的是 launch 阶段。⇒ 本机唯一可派发的 TUI agent 是 qoder，F-302/F-303 的 TUI 验收因此封顶在「插件侧实现 + 单测齐全，真机受上游限制」。

### 11.5 顺带拿到的正面回执

- **超时自动续跑全链**（ev 235→239）：`running → paused → queued → 重新 launched`，`resumedCount` 1，熔断闸（`timeout_resume` audit 5 条 / `timeout_final` 4 条 / `circuit_open` 2 条）与状态机 `paused → queued` 一致；没有走被禁止的 `running → queued`。
- **TUI 收口仍无兜底判据**：agent 12:47 前后就提交完了，任务一路挂到 600s 超时才收口——即 §10.4/PRD 决议 32② 记的缺口，本波未修（需要新的收口判据，属数据面改动）。
- **失败面不残留**：T-32/T-33 无 worktree、无 paneKey 落库，`launch_failed` 审计各 1 条。

### 11.6 计数与基线（波 N）

- `requirement-audit-1xx-3xx.md`：F-302、F-303 判定**保持「部分」**，但结论从推测改写为有真机根因（§11.2/§11.3）；计数：**已闭环 15 / 部分 3**（订正：本行原记 14/4，是波 N 上半场快照；同波 §12 中 F-205 转闭环后最新为 15/3，与 requirement-audit-1xx-3xx.md 一致）。
- 套件复跑：23 文件 / **660** 用例全绿（波 N 上半场未改代码；下半场的注入修复见 §12，套件升到 661）。

## 12. 波 N 下半场（13:01–13:12Z）：F-205 注入在真机上根本送不进去 —— 宿主活动-worktree 门 + 修复

### 12.1 缺陷

`fleet.action inject` 打在刚派发完的 T-34 上直接失败：`host call "terminal.sendText" 失败 [action_failed]: no active worktree is available for terminal input`；同一任务先 `fleet.action focus` 再隔几秒 inject 就成功。T-31 第 3 轮命中过另一条门：`terminal is outside the active worktree`。根因是宿主契约，不是插件逻辑：`terminal.sendText` 先取 `resolveActiveWorktreeContext()`，再用**该活动 worktree** 的终端列表核对 `terminalId`（`src/main/plugins/workers/host-api/plugin-host-method-bindings.ts:199-208`），而 fleet 的 agent 终端建在后台 worktree（`workspace.create` 带 `open:false`）⇒ 只要用户没把窗口切到那台终端，注入必然被拒。**这属于「看板点注入却没反应」级别的真缺陷**，此前只有桩化单测（假 host 的 sendText 永远成功），所以从未暴露。

### 12.2 修复（一处收口）

`worker/host/orca-host.mjs` 的 `terminal.sendText` 包装：① 先对同一 `terminalId` 调 `terminal.focus`（focus 无活动-worktree 限制，会把窗口导航过去）；② 送字若撞上 `outside the active worktree` / `no active worktree is available` 两道门，等 500ms 再重试**一次**（focus 是渲染器导航，宿主读数要等它回报——实测同帧重试仍撞门、隔 4s 通过）；③ 其它错误立刻上抛，不重试（否则 agent 会收到两条同样文本）；④ `terminal.focus` 自身不可用/失败被吞掉，最终仍由 `sendText` 如实报错。收在 host 桥意味着 `fleet.action inject`（`task-actions.mjs`）、`fleet.action answer` 与 `runner.resume` 的答复注入（`orca-runner.mjs:616`）三条路径同时受益，无需各写一份（先前在两处各写一份的做法已回退）。

### 12.3 验收证据（机读）

- 修复前：13:08:49 inject → `ok:false`，报 `no active worktree is available`；13:09:24 `au 598 task.focused` → 13:09:29 inject 成功 → `au 599 task.injected {textLength:89}`。
- 修复后（13:11:18 `plugin dev reload`，**不做任何手动聚焦**）：13:11:31 inject → `ok:true` → `au 600 task.injected {textLength:91}`，且只有这一条（重试没有造成重复入账）。
- **agent 真收到文本**：Qoder 自己的会话文件 `C:/Users/Admin/.qoder/projects/C--Users-Admin-orca-workspaces-orca-fleet-console-agent-T-34/7e7ad640-98ad-4887-8d20-893880f28f93.jsonl` 中，注入标记 `FLEET-INJECT-PROBE-9137` 出现 6 次、修复后那次的 `FLEET-INJECT-PROBE-9137B` 出现 3 次，agent 回出的 `FLEET-INJECT-ACK-9137B` 出现 4 次。
- 顺带：T-34 是 `pause T-31` 之后 **1 秒内**被派发的（`ev 248 running→paused@13:08:04.581` → `ev 249 launched@13:08:15`）——名额=1 的排队语义（`SLOT_STATUSES = running/wait_review`）在真机上闭合。
- 单测：23 文件 / **661** 用例全绿（`orca-host.test.mjs` 新增门控重试用例 + 透传用例钉住 focus 在 sendText 之前）。

### 12.4 F-506 同时闭环

`fleet.command` 的 `fleet.openBoard`（13:02:07，`已打开作战地图（fleet.fleet）`）与 `fleet.newTask`（12:57:20）在实机执行到位，五条命令全覆盖；裸名 `openBoard` 被 `invalid_params` 拒绝并回列注册名。计数：4xx-6xx → **已闭环 13 / 部分 5**。

## 13. 波 O（13:15–13:23Z）：F-601 缺的 `tool_call` 事件真的补上了（两个底座各一条生产路径）

### 13.1 缺口与实现

PRD §3.6 要求事件归一化成 output / tool_call / done / failed 四类「可按 run 查询」。此前只有三类：`classifyHeadlessEvent` 只认 `assistant` / `result`（`tool_use` 块被当噪声丢），`agent.tool.before` 钩子只做 F-302 计数（`fleet-hooks.mjs` 里连事件都不写）。本轮补齐：

- **无头底座**：assistant 消息里的 `tool_use` 块 → `toolCalls:[{tool,toolUseId}]`（`name` 缺失记 `unknown`，`id` 缺失省略）→ 调度器 ingest 逐条 `appendEvent(taskId,'tool_call',{tool,toolUseId},{runId})`。单条 assistant 最多写 32 条（防异常洪流）；与 `headless_output` 互不排斥（一条消息既有文本又有工具调用时两条都落）；去重 key 含 toolCalls，重复窗口不会重复入账。
- **TUI 底座**：没有 `terminal.read` 事件流，`agent.tool.before` 是唯一数据源 ⇒ 命中 fleet 任务的每条调用先写 `tool_call`（run 归属取该任务最后一条 `launched` 的 run_id），再走 F-304/F-302 决策。**无头 kind 跳过**（否则与 stream-json 通道双计）。F-304 拒绝同时补 `appendAudit('tool_deny',{taskId,tool,pattern})`——以前拦了什么完全没有痕迹。

### 13.2 真机回执（T-35，`agentKind:'qoder'`，13:22:13 派发）

| 序号                               | 证据                                                                                                                    | 结论                                                                      |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `ev 258 launched`                  | `run_id=422be86a-9306-4e7d-a519-9347a17abaa1`，`payload.runId=identity:wt2:local:ff5e6be4-…`，`paneKey=term_69d3d409-…` | run 归属的双命名空间口径照旧（列=store run_id，payload=宿主 workspaceId） |
| `ev 259 tool_call {"tool":"Read"}` | 13:22:14.784，`run_id=422be86a-…`                                                                                       | `dev hook agent.tool.before` 放行路径确实落事件，且**盖到同一 run**       |
| `ev 260 tool_call {"tool":"Bash"}` | 13:22:15.316，`run_id=422be86a-…`                                                                                       | 被 F-304 拒绝的调用同样留痕（拦下也是发生过的事件）                       |
| `au 609 tool_deny`                 | `{"taskId":"T-35","tool":"Bash","pattern":"git\s+push(?:(?!&&                                                           | \|\|                                                                      | ;   | \|  | \n).)*--force(?![-\w])"}` | 拒绝理由可追溯；钩子返回 `decision.kind="deny"` |
| 对照：`terminalId:"term-foreign"`  | 返回 `continue`，T-35 时间线没有第三条 `tool_call`                                                                      | fleet 边界没被放宽（用户自己的 agent 不受影响）                           |

派发小记：`fleet.createTask` 必须给真 projectId（`wt2` 这种别名会被 `action_failed` 拒绝并回列 4 个 UUID）；不给 base 的新任务落 `pending_approval`，`fleet.action approve {payload:{base:"main"}}` 之后才进队列。

### 13.3 计数与套件

- F-601：部分 → **闭环**（四类事件都有生产方 + 真机按 run 盖章）。4xx-6xx：**已闭环 14 / 部分 4 / 未做 0**。
- 单测：`orca-runner.test.mjs` +3（toolCalls 归一化、纯 tool_use 无 name、含 toolCalls 的重复窗口去重）、`fleet-scheduler.test.mjs` +1（tool_call 落库 + runId 归属 + 脏条目忽略）、`fleet-hooks.test.mjs` +6（TUI 写入 / 无 runId 列时退 payload.runId / 无头跳过 / 外来终端不写 / 拒绝留痕 / 记账抛错不改决策）。
- 套件：**23 文件 / 670 用例全绿**（波 N 的 661 → +9）。

### 13.4 顺带闭环 F-503（六个卡片动作的真机回执集齐）

波 O 派发 T-35 时把此前只欠「记录」的几条一次性拿全：**approve**（13:22:02 `ev 257 transition pending_approval→queued {reason:"approved",actor:"user"}`）、**pause**（13:23 `tasks.status='paused'`）、加上已在 §12 的 **inject**（`au 600 task.injected`）、波 L 的 **answer**/无头续跑与 **resume**（T-34 13:13:15 新 `launched`）、波 M 的 **focus**（`au 598 task.focused`）、决议 32 的 **reject**（T-18 `wait_review→failed(review_rejected)`）。⇒ F-503 部分 → **闭环**，4xx-6xx 计数 **已闭环 15 / 部分 3**（余项 F-403 真实 PR 受 hosts 策略阻挡、F-405 按设计只提示不自动清理、F-504 差一张 `whenHidden:"keep"` 的隐藏态截图，均非插件侧可修）。

## 14. 波 P（2026-12-08）：用 fleet 插件自举修自己

### 14.1 D1 收尾指令在真实派发链闭环

- **真机**：审计出现 `kind=prompt.wrap_up` 且 `detail` 带 `via=dispatch` 共 3 条；T-40 的 Qoder 会话落盘文件首条用户消息含【fleet 收尾】四字；库内 `tasks.prompt` 未被改写（注入只作用于发出去的文本）。

### 14.2 D3 工具护栏绕过已堵

- **单测**：生产调用顺序是 `firstDenyMatch(denyPatterns, normalizeDenyScanText(toolCommandText(input)))`；归一化后 `git -c core.x=1 push -f`、`git -C /repo push --force`、`git --no-pager push -f` 三种写法都能命中。指针：worker 侧护栏 `firstDenyMatch` / `normalizeDenyScanText` / `toolCommandText`。
- 已知取舍：`clean` 只拦含 `f`/`d`/`x` 的簇，同簇 `n` 视为 dry-run；`checkout .` 与 `restore .` 有意不拦。

### 14.3 D4 base 校验补齐

- **单测**：`worker/host/task-actions.mjs` 的 `validateBaseRef` 拒绝 `..`、反斜杠、控制字符、前导短横、`@{`、双斜杠、尾斜杠、`.lock` 后缀、超过 200 字符；允许 `A-Za-z0-9._@/-` 加至多一处 `~n` 或 `^n`。指针：同文件 `validateBaseRef`。

### 14.4 D5 宿主拒绝可见化

- **两者**：`worker/observer/observer.mjs` 识别 `consent_required` / `capability_denied` / `not_permitted`，写 `observer.host_denied` 与 `observer.host_denied_recovered`；通知侧 3 次上限加 10 分钟冷却。
- **真机**两个边界都拿到：一窗口 `delivered:true` 三条加 `host_recovered`；另一窗口 `delivered:null` 且 `error` 为 `plugin is not enabled with current consent`。

### 14.5 D6 终止原因标签

- **单测**：看板卡片显示拒绝/失败原因标签（editor 侧）。指针：editor 侧看板卡片。

### 14.6 D7 事件来源标记

- **真机**：事件 payload 增加 `source` 字段；实测 T-43 运行期事件已带 `source=agent`。指针：T-43 运行期事件。

### 14.7 D8 队列饿死可见性

- **真机**：worker 快照新增 `starvation` 字段（`projectId` / `projectLimit` / `blockedCount` / `oldestQueuedAt` / `holders`）；看板排队区副标题与迷你面板 tooltip 展示挡住的任务；审计新增 `queue_starved` 与 `queue_starved_cleared`。三条真机回执：`au 651`（DeepTutor，`blockedCount 5`，`holders` 最长 9.5 小时）、`au 677`（orca-fleet-console 自身被自己挡住）、`au 690`（放行后 `queue_starved_cleared`，随后 T-43 自动派发）。

### 14.8 D9 已知缺陷

- **真机**（审计字段观测）：`prompt.wrap_up` 的 `promptLength` 记的是注入前长度，与已注入语义不符；本波已派 T-44 修（改为同时记 `rawLength` 与 `sentLength`）。指针：`prompt.wrap_up` 审计字段、T-44。

### 14.9 计数不变

- **两者**（沿用既有判定）：`requirement-audit-1xx-3xx.md` 与 `requirement-audit-4xx-6xx.md` 本波均为 已闭环 15 / 部分 3。说明本波修的是台账未覆盖的真机缺口，不改变既有判定。

### 14.10 套件

- **单测**：合并 T-40/T-41/T-42 后 23 文件 880 用例全绿；T-43 只改 `.gitignore` 与两份文档，不动代码。

### 14.11 本波新发现的运维事实

- **真机**（运行观测）：`fleet.action` 的 `approve` 是双用途（`pending_approval` 到 `queued`、`wait_review` 到 `done`），不合并分支（合并由主会话手工做），但**会按 `PR_PROJECT_MAP` 尝试开 PR**：失败只记 `pr.skipped` 并在响应里回 `prError`（实测 9 条，最新 `au 703`：`项目 "741081f7…" 不在 fork+PR 映射里（支持 deeptutor），跳过 PR 创建`；另有 2 条 `GitHub token 缺失（githubTokenProvider 未配置或返回空）`）。⇒ F-403 的代码路径每次评审放行都会被真实走到，剩下的只有映射 / 令牌 / 传输三件事。
- **真机**（运行观测）：`projectLimit=3` 且 `wait_review` 占名额，审阅不及时会让同项目排队任务永久饿死。
- **真机**（运行观测）：宿主 consent 指纹绑的是插件清单而非 worker 源码，改了 17 个 worker 文件后指纹未变。
- **真机**（运行观测）：`au 681 scheduler.unavailable`（15:15:09Z）—— 主会话在插件自身工作树做 `git merge` 时，git 替换文件的瞬时窗口被 worker 启动的动态 import 撞上；而 `loadScheduler` 只在启动时调一次，失败即 `schedulerRef.current = null` 且不再重试，**该 worker 进程永久没有调度器**，只能等宿主下次重启。本波已派 T-48 修（启动重试 3 次 + 区分 transient + 运行期自愈记 `scheduler.recovered`）。

**未验证清单**：看板 starvation 副标题的整窗目视；4.2 首帧渲染计时（已派 T-45）；F-202 的 TUI 真机记录（已派 T-47）；D10 修复（已派 T-48）。

## 15. 波 Q（2026-12-08 15:50–16:15Z）：自举修自己 —— D12/D13/D14/D15 落地，D16 假收口暴露

本波全部由 fleet 插件自己派活（T-50…T-57），主会话只做契约、审核与合并；每条缺陷都有生产库或 worktree 级证据，详见 `docs/live-completeness-audit.md` §16–§20。

### 15.1 本波闭环的缺陷

| 编号 | 缺陷                                                                                                                                                                                | 处置                                                                                                                                                                                   | 证据                                                                                                                                            |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| D12  | worker 入口模块图静态依赖 `fleet-scheduler.mjs`，调度器文件缺失/瞬时不可读时整个 worker 在 import 阶段崩溃（宿主重试 3 次后置 `errored`，且**不自愈**）                             | T-52：`computeStarvation` 抽到 `scheduler/starvation.mjs`，入口图不再静态依赖 scheduler；新增 `entry-module-graph.test.mjs` 回归                                                       | 合并 `6ec1f28c`，套件 912                                                                                                                       |
| D13  | 看板 §4.2 首帧/首数据帧耗时不可观测（`orca plugin logs` 不收 frame 的 `console.info`）                                                                                              | T-53：新增 `fleet.reportMetric` 请求 → `board.metric` 审计                                                                                                                             | 合并 `dd2c07f0`；真机 `au 807 first-frame-ms=461`、`au 808 first-data-frame-ms=462`（**口径**：窗口隐藏、由 `orca plugin shot` 强制绘制时取到） |
| D14  | 收口链路两处断：① 事件映射 `paneKey ?? terminalId` 只取一个键（宿主 `paneKey` 与落库 `term_…` 不同口径）；② 对账 `agents.list()` 只查焦点 workspace，舰队 pane 都在各自 worktree 里 | 主会话自改 ①（`904aed4a` 多键候选 + `agent_event.unmapped` 诊断）；T-56 改 ②（按 running 任务解析 workspace 追加 `agents.list { workspaceId }`，旧宿主 `invalid_params` 永久退回无参） | 生产库**第一条** TUI 收口（16:07:53 `running → wait_review reason=agent_done`）证明 ① 必需；② 待 T-56 合并后复验                                |
| D15  | 派发命令没有按宿主 `terminal.create` 的 **4096 字符**上限做前置校验（T-54：3936 原文 +161 收尾 = 4097 → `launch_failed`，任务 `failed` 且 branch/worktree 为空）                    | T-55：`planHeadlessDispatchPrompt`（原样 → 去收尾指令 → 二分截断）+ `HOST_TERMINAL_COMMAND_MAX`，调度器与 runner 共用一口径                                                            | 合并 `64243a46`，套件 **920**                                                                                                                   |

### 15.2 本波新暴露的缺陷

- **D16 假收口（未修，待派）**：宿主在**新会话建立后立刻推一次 `state: done`**（会话尚未进入 working 的初始快照），插件把它当成「干完了」→ 任务在 launched 后 2 秒被收口成 `wait_review`。取证：T-57 16:09:23 收口、`change_summary` 记「0 提交」，而其 worktree 的 `worker/main.mjs` / `main-wiring.test.mjs` mtime 为 16:11:18 / 16:11:54（**收口后 2 分钟仍在改**）。T-51 的 launched→done 仅 3 秒、T-51-2/T-51-3 三次续跑，同一根因。影响：假收口占名额、真完成不再收口、`change_summary` 永远停在 0 提交，审核链路实质断裂；续跑 / 超时自动续跑会反复踩。处置方向：收口加 latch（**本回合已观察到非 done 状态**才认 done，或分支已有提交兜底），未满足记 `agent_event.done_ignored`；事件路径与对账路径必须同口径。
- **观察项（未定性）**：每个任务的 worktree 里都有**两个**终端（一个闲置 PowerShell），而时间线只记录一个 launched paneKey —— 疑似派发链多建了一个终端，属资源泄漏候选。

### 15.3 PRD 缺口与仍未验证

- **`cancel` 动作缺失**：`fleet.action` 的 worker 只实现 `approve|reject|inject|answer|pause|resume|focus|markSeen`，实测报 `未知动作 "cancel"`；卡住的任务只能 `pause`（paused 不占名额），无法取消。**已派 T-60**：`runner.cancel` 与 `cancelTaskTerminal`（pause 的止血通道）本已存在，缺的只是动作接线 —— 终态复用 `failed`（`reason=cancelled_by_user`），不新增状态、不删 worktree/分支、不开 PR。
- **D10 / D12 真机复验**（挪走 scheduler 文件 → reload → 期待 `scheduler.unavailable {transient:true, attempts:3}` + `scheduler.recovered`）：**必须等没有任务在飞时再做**，否则不可用窗口会吞掉在飞任务的收口。
- `agent_event.unmapped` 诊断至今零条，仍无真机样本。
- F-202「完成收口」只半边打通（事件路径已通，对账作用域待 T-56 合并复验；且 D16 未修前，任何收口都不可信）。

### 15.4 波 Q 后半（16:18–16:24Z）：D16 第三次复现 + **D17 agent 被回合上限掐死**

- **D16 第三次复现且机理坐实**：T-58 launched 16:18:33 → 16:18:35 假收口（2 秒、0 提交）；20 秒后宿主 `orca agent list` 报同一 worktree 的 agent `state=working` —— 宿主先推一次 `done`（会话初始快照）再转 `working`。T-59 在 16:23:05 同样被假收口（**第四次**）。T-58 在修（latch 放 `main.mjs:717` 的 `forwardAgentEvent`，该入口同时覆盖事件路径与对账回调）。
- **D17（新，两半）**：
  - 派发侧：`buildHeadlessCommand` 只在 `task.maxTurns` 为正数时拼 `--max-turns`，我们的派发从不设 ⇒ CLI 默认 **80 回合**。T-56 的 agent 跑 539 秒 / 80 回合后被 `error_max_turns` 终止且未提交（改动由主会话审核后代为提交 `77b9b524`，合并 `afcb8693`）。**T-59 在修**（默认上限 + 审计可见）。
  - 收口侧：宿主事件带 `mainAgent.outcome`，我们完全没用，**错误结束与正常完成不可区分** —— 假收口把「agent 挂了」伪装成「干完了」。待派（收口按 outcome 分流：错误结束转 `failed` + 审计 + `needs_you`；判不出则维持现状）。
- **对账路径的 latch 缺口**：`forwardAgentEvent` 是两条路径的共同入口，但 observer 轮询只合成 `done`，**poll 观察到的 working/blocked 不会喂 latch**；事件丢失的回合会被 latch 永久挡住 —— 与 D17 收口侧合并成一条任务处理。
- 基线：合并 T-55 `64243a46` / T-57 `5055e053` / T-56 `afcb8693` 后，插件线全量 **26 文件 / 942 用例**全绿。

## 16. 波 R（2026-12-08 16:47Z – 2026-12-09 00:16Z）：D16/D17 真机闭环，D20 自愈失效与 D19 outcome 恒缺暴露

本波仍全部由插件自举派活（T-61 探针、T-62、T-63、T-64、T-65），主会话只做契约、审核、合并与真机取证；逐条证据见 `docs/live-completeness-audit.md` §22。

### 16.1 本波闭环

| 编号                | 缺陷                                                    | 处置                                                                                           | 证据                                                                                                                                                                                                                       |
| ------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D16                 | 会话建立瞬间的初始 `done` 被当成完成 → 假收口           | T-58 `done-latch.mjs` + `forwardAgentEvent` 共同入口；T-62 补 observer 轮询喂 latch            | **真机完整闭环**（T-61）：16:47:19 launched → 16:47:21 `agent_event.done_ignored{no_working_seen}` → 16:47:26/31 `tool_call` → 16:47:31 `running→wait_review` → 16:47:41 `change_summary` 1 提交；第二轮初始 done 同样被挡 |
| D17（派发侧）       | 无头派发不设 `maxTurns` ⇒ CLI 默认 80 回合把 agent 掐死 | T-59 默认 200 + 审计记来源                                                                     | T-61 `AU 860 launch {maxTurns:200, maxTurnsSource:"default"}`；T-62 `AU 877` 同                                                                                                                                            |
| D17（收口侧）       | 错误结束与正常完成不可区分                              | T-62 按 `mainAgent.outcome` 分流（failure/interruption/cancellation/superseded）+ 轮询喂 latch | 代码与单测落地（合并 `7f89e9a5`），但**真机不可触发** → 见 D19                                                                                                                                                             |
| `cancel` 的 UI 入口 | worker 有 `cancel`（T-60）但看板无入口                  | T-63 两步确认取消（卡片/抽屉同源，武装态随快照与换任务复位）                                   | 合并 `bdd8f71c`；`queued` 首次有人工入口                                                                                                                                                                                   |
| D12                 | 入口模块图静态依赖 scheduler ⇒ 缺模块时 worker 崩       | T-52 已修                                                                                      | **真机成立**：`scheduler.unavailable{transient:true,attempts:3}` 期间 `fleet.snapshot` 正常、`revision` 持续自增、`orca plugin logs` 无新崩溃条目                                                                          |

### 16.2 本波新暴露

- **D20 调度器运行期自愈真机失效**（T-48 声称已修）：两次受控复验（16:49、00:13）里，文件放回后即便 observer 持续发帧（`revision` 1→5、刻意 45 秒不发请求），**`scheduler.recovered` 一条都没有**；只有 `orca plugin restart` 冷启动（`revision` 归 0）才恢复。⇒ 调度器缺失后插件**静默地永久失去派发能力**。且 `maybeRecoverScheduler` 失败分支 `catch {}` 无审计，无法区分「没被调用」与「一直失败」。已派 **T-64**：先做「失败解析是否被负缓存」的最小实验，再补 `scheduler.recovery_failed` 限频审计与连续失败时的 `needs_you` 告警。
- **D19 收口判据在真机恒缺**：宿主真实 `agent.status.changed` payload **没有 `mainAgent`**（四次收口的 `transition.detail.payload` 键只有 `workspaceId, workspaceListId, paneKey, terminalId, title, state, receivedAt, sessionId, worktreeId`），T-62 的 outcome 分流是死代码；另一侧，最近 200 条事件**没有一条 `headless_result`**（result 行被挤出读窗），且 `classifyHeadlessEvent` 丢掉了 `subtype / terminal_reason / error_code`。⇒ 错误结束仍会被收口成 `wait_review`。处置：改用 result 行信号 + 收口前主动读终端尾部；真机验证用 `maxTurns=3` 探针（**T-65** 在飞）。
- **观察项**：reload 后约 10 秒 `observer.host_denied{consent_required}`，同一秒连发 **3 条** `notify.sent{host_issue}` —— 通知去重有缺口。

### 16.3 基线与在飞

- 合并 T-62 `7f89e9a5`、T-63 `bdd8f71c`（均已 approve 进 `done`，PR 因 F-403 跳过）；插件线全量 **27 文件 / 976 用例**全绿。
- 在飞：T-64（D20）、T-65（D19 取证探针 `maxTurns=3`）；待派：D19 修复（brief 已备）。
- 仍未验证：`agent_event.unmapped` 仍零样本。

---

## 17. 波 S（2026-12-09 00:30–00:40Z）——终端泄漏定性、D20 闭环、D21 派单

### 17.1 本波关闭

| 编号                           | 缺陷                                                           | 处置                                                                                                                                                                                     | 证据                                                                                                                                                                                                                                                                                  |
| ------------------------------ | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D20                            | 调度器缺失后运行期自愈真机失效 + 失败路径静默                  | T-64：`postState` 先自愈再推送、独立 unref 兜底定时器、每次尝试换查询串防负缓存、`scheduler.recovery_failed`（按 reason 去重 + 上限 12）、连续 3 次失败告警 `scheduler.recovery_stalled` | **真机闭环**（`d20-retest.sh`，base 944）：`AU 945 scheduler.unavailable{attempts:3}` → `AU 950 recovery_failed{failures:1}` → `AU 954 recovery_stalled{delivered:true}` → 放回文件后**零请求、无冷启动** `AU 956 scheduler.recovered{attempts:18, elapsedMs:16142}`；合并 `d0d25fc4` |
| 终端泄漏「每任务两个终端」定性 | T-67 只读诊断（新增 `docs/terminal-leak-diagnosis.md` 232 行） | 归属彻底查清：成对的第二个是**宿主为无 agent worktree 补的裸主终端**，不在插件可关白名单；插件侧只关最后一条 `launched` 的 paneKey，且只有 pause/cancel 会关                             | 85 存活 = 48 已记录 + 37 未记录、26 孤儿、`done` 任务仍持 42 活终端、8 个多轮任务多出 11 个；`runtime-worktree-terminal-provisioning.ts:229-238`、`plugin-opened-terminals.ts:7,15-20`；合并 `bf4d7235`                                                                               |

### 17.2 本波新暴露

- **D21（插件侧，已派 T-68）**：approve / reject / 无头自然完成 / 超时 / launch_failed 都不关终端；多轮 resume 只记最后一个 paneKey，历史轮次全成孤儿。修法：终态与新轮次顶替时关闭该任务**全部已记录** paneKey（只认 `launched`，绝不碰宿主终端）；wait_review 不关（评审要看现场）。
- **宿主缺口（插件无法单独收口）**：① 宿主为无 agent worktree 补的裸主终端既不可关、也没有 create 入参可声明「终端我自己建」；② 本检出无 `workspace.remove`，worktree 回收只能给提示。根治需宿主侧补能力。
- **令牌落盘核查结论**：完整 40 位令牌在仓库工作树、全历史、插件生产库、宿主 AppData 日志、临时目录与 `ai-fleet-console` 仓中**均 0 命中**；仅 8 位前缀作为扫描关键字出现在审计散文（历史 2 处），工作树已抹除；唯一 34 位「像令牌」命中是 orca 宿主自带测试夹具 `src/main/bots/bot-memory-history.test.ts`。历史不改写（需 force push）。仍需用户在 GitHub 撤销令牌。

### 17.3 基线与在飞

- 合并 T-67 `bf4d7235`、T-64 `d0d25fc4`（均已 approve 进 `done`，PR 因 F-403 跳过）；插件线全量 **27 文件 / 980 用例**全绿。
- 在飞：T-66（宿主故障通知去重）、T-68（D21 终端收口）、T-69（PRD 里程碑覆盖度只读盘点）。
- 待派：**D19**（brief 已按波 S 新状态更新）——与 T-68 在 `orca-runner.mjs` / `fleet-scheduler.mjs` 文件重叠，按文件归属规则等 T-68 落地后再派。
- 仍未验证：`agent_event.unmapped` 仍零样本。

## 18 波 T/U（2026-12-09 01:15–01:31Z，D19 落地 + 派发链路 D22/D24）

### 18.1 本波关闭

| 编号            | 缺陷                                                                                                              | 处置                                                                                                                                                                                                                                                                                                                                                                                                                        | 证据                                                                                                                                 |
| --------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| D19（判据部分） | 收口错误判据 `mainAgent.outcome` 真机恒缺、result 行字段被 `classifyHeadlessEvent` 丢弃、`headless_result` 不入账 | T-70：result 分支原样带出 `subtype` / `terminal_reason` / `error_code`（数字转字符串）/ `errors`（前 5 条）并落时间线；新增 `isHeadlessResultError` + `extractLastHeadlessResult`；`worker/main.mjs` 在 **done 迁移之前**读终端尾部取证，错误结果 → `routedState='error'` → `failed` + `agent_error`，审计与 `needs_you` 干预带 `signal:'result_line'`；取证失败只记 `agent_event.result_probe_failed` 并**仍按 done 收口** | 合并 `1083e5be`；全量 **28 文件 / 1009 用例**全绿；6 个改动文件全在边界内，未新增 `terminal.close`。**但真机探针显示尚未闭环 → D24** |
| D21             | 收口与多轮续跑不关本任务 fleet 终端                                                                               | T-68 合并 + 真机五证：`AU 972/975`（approve）、`AU 992 {T-66, closed:2, context:timeout_final}`（**多轮任务一次关掉两轮终端**）、`AU 995`（T-71 approve）、`AU 1006`（T-70 approve）、`AU 1019 {T-73, context:reject}`                                                                                                                                                                                                      | 合并 `992848a3`；宿主补的裸主终端仍不可关（白名单外），`recycleHint` 已点明两类终端（T-71 `76f96675`）                               |

### 18.2 本波新暴露

- **D22（插件侧，T-72 在飞）**：无头派发的命令行在 **Windows PowerShell** 下参数边界被破坏。
  - 根因 1：`quoteHeadlessArg` 按 POSIX 惯例转义（双引号前加反斜杠、反斜杠翻倍），而 PowerShell 里反斜杠不是转义符 → 提示词中每个双引号都会提前闭合字符串。
  - 根因 2：PowerShell 把参数交给原生 `qodercli.exe` 时按空格重排；`qodercli` 的 `query` 是变参，**任何以双横线开头的碎片都被当成选项** → `unknown option` → CLI 立刻退出。
  - 真机：T-66（提示词 1681 字符、4 个双引号、命令长 1946，未触发 D15）真实 argv 被切成 **108 段**，第 106 段是收尾指令里的 `--hard，放行由人工在看板点；③`。复现法：`planHeadlessDispatchPrompt` 重建命令 → 把 `qodercli` 换成打印 argv 的脚本 → PowerShell `Invoke-Expression` 执行。**只看 `Parser::ParseInput` 的 AST 会误判成「只有 2 个参数」，必须看真实 argv。**
  - 连带：T-70/T-71 只是侥幸没炸（碎片里没有以双横线开头的 token），但提示词同样被切碎——T-70 简报里的证据 JSON 送达时已变成 `{\type\:\result\…}`。
- **D22b（随 T-72 一并修）**：派发失败零检测。T-66 首轮 1800 秒 0 条 agent 事件、任务一直 `running`，超时自动续跑重发同一条坏命令仍 0 事件，全程无审计无通知——「agent 根本没起来」与「agent 跑了很久」在观测上同形。
- **D24（新，高；等 T-72 落地后派）**：D19 的收口前取证**时机过早**。真机 T-73（`maxTurns=3`）：result 行确实完整可读（终端尾部 108–118 行，`subtype:error_max_turns` / `is_error:true` / `num_turns:3` / `terminal_reason:max_turns` / `error_code:47902`），但 CLI 落行时刻与宿主 `done` 触发的取证在**同一秒**，读到的是未写完的尾行 → `reason:'no_result_line'` → 仍收口成 `wait_review`。要修成有界重试（0 / 1.5 / 3s 三读，预算覆盖整个窗口）、区分「正在写」与「确实没有」，并按 `taskId + paneKey` 去重（真机同一秒发了两条 `result_probe_failed`）。
- **D25（新，已派 T-74）**：工具护栏（F-304）把 Edit/Write 的**文件正文**当命令文本扫。`toolCommandText` 取不到 `command`/`cmd`/`script` 时退化为 `JSON.stringify(整个入参)`，于是正文里的破坏性 git 字面量（文档引用、测试断言）直接命中 `DEFAULT_TOOL_DENY_PATTERNS` 并 deny。真机：`AU 1021 tool_deny {T-72, Edit, reset --hard 那条模式}`，01:31:46——T-72 正在补 D22 的回归测试就被挡。危害是系统性的：fleet 自己的审计文档、`FLEET_WRAP_UP_DIRECTIVE` 原文、`fleet-hooks.test.mjs` 断言都含这些字面量，后续所有改这类文件的派发都会被挡，甚至诱导代理改写测试断言来绕过护栏。修法：命令类默认模式只对承载命令的工具生效，配置侧 `denyPatterns` 保持可显式加宽。
- **D23（候选，未派）**：D15 降级阶梯「原样 → 去掉收尾指令 → **尾部截断**」，对「开头是任务、结尾是约束」的简报恰好切掉最不能丢的尾部。真机：T-70 命令 `reason=command_truncated`、长度恰为 4096，波 S 的通知面禁令与基线条目被切掉（合并前逐文件审确认它没有因此越界）。
- **派发纪律（本波起，已验证）**：D22 修好之前，主会话简报**不得含双引号、反引号、美元符、反斜杠，也不得出现以 `-` 开头的 token**，派前用 argv 复现脚本自检。T-72（1992 字符 → 8 段 argv、单参数 2153）与 T-73（833 → 8 段、单参数 994）都因此正常起跑。

### 18.3 基线与在飞

- 合并：T-68 `992848a3`、T-69 `26e801b0`、T-71 `76f96675`、T-70 `1083e5be`；审计 §24 `7a7f5b5b` + 本波文档更新。
- 套件基线：980 → 996 → 999（T-71 后）→ **1009**（T-70 后，28 文件）。
- 在飞：T-72（D22 + D22b）。
- 待派：**D24**（D19 才算闭环）、宿主故障通知按故障期去重（T-66 原任务重派）、首屏渲染完成计时（需先放开 `fleet.reportMetric` 白名单）、D23。除 D25 外都要改 `main.mjs`，按文件归属排在 T-72 / D24 之后。
- 在飞：T-72（D22 + D22b）、**T-74（D25，01:36 派发，launch 后 3 条 agent 活动确认落地）**；两者文件不重叠，可并行。
- 仍未验证：`agent_event.unmapped` 零样本；「成功结束」一侧已闭环，「错误结束」一侧停在 D24。

## 19 波 V（2026-12-09 01:36–01:47Z，D22 半修、D25 闭环、文件通道立项）

波 U 的账记完后主会话继续用同一台真机推进，本波全部是「派活 + 审核」，主会话没有写一行业务代码。

### 19.1 闭环

| 条目                                     | 任务 | 合并       | 套件        | 判定依据                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------------------- | ---- | ---------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D22 派发命令被 PowerShell 拆碎（致命侧） | T-72 | `1fd0a898` | 1009 → 1024 | 真机探针 T-75：提示词仍是**单个 argv**，`--hard`、`--force-with-lease` 片段不再被当旗标，T-66 的 unknown option 立即退出消失。方言分派（win32 → PowerShell 单引号逐字串）+ 提示词前 `--` 终止符两道都生效                                                                                                                                                                             |
| D22b 派发失败零检测                      | T-72 | 同上       | 含 +15 用例 | 新增 `pollDispatchFailures`（窗口默认 60s，只扫 running 无头任务，已有 agent 事件即跳过）与调度器 `detectDispatchFailures`（在 `ingestRunnerEvents` 之后、状态迁移之前取证，迁 `failed(dispatch_failed)` + `needs_you` + `task.dispatch_failed` 审计声明 `autoResumeSuppressed`，不参与熔断连败）。**真机尚无失败样本可触发**，与 `agent_event.unmapped` 同属「单测覆盖、零真机样本」 |
| D25 护栏把 Edit/Write 正文当命令扫       | T-74 | `00de7aa2` | 1024 → 1031 | `isCommandTool`（工具名白名单或入参含字符串 command）收窄默认禁用面；配置侧 `denyPatterns` 仍对任意工具生效；注释补上「不扫正文无安全损失」的论证。测试覆盖含真机那条误杀字面量的放行断言，边界零越界                                                                                                                                                                                 |

### 19.2 新缺陷 D22c（高，已派 T-76）

- **现象**：T-75 字节级验收证明引号在链路上**全部丢失**（`{"taskId":"T-99"}` → `{taskId:T-99}`），单引号、反斜杠对、美元符、反引号则原样保留。根因是 PowerShell 5.1 把字符串交给原生 exe 前重拼 Win32 命令行、用双引号包裹却不转义内嵌双引号，对端 CRT 再解析就吃引号。**按方言引用不可能无损**，所以 T-72 只能算半修（见 §24.10）。
- **影响**：提示词是插件的核心输入面。代码片段、JSON、命令行示例、含引号的中文标点旁注，都会在子代理那里静默变形；代理不会报错，只会照着错的内容干活——比崩溃更难发现。
- **修法（T-76 的契约）**：提示词不进命令行。派发时把最终文本写入系统临时目录的任务专属文件，命令行只拼一段无引号、无反斜杠、路径无空格的指针文本，另加 `--attachment <路径>` 作第二投递通道；仅当写文件抛错才退回内联引用（并记审计）；终态尽力删除该文件。**顺带解掉 D23**：提示词长度与命令行长度解耦后，D15 的 4096 尾部截断对提示词不再有约束力。

### 19.3 D24 的现状（未闭环，排在 T-76 之后）

- 探针样本从 1 条涨到 4 条：T-73（maxTurns 错误收口）01:29:06、T-72（成功）01:37:52、T-74（成功）01:40:22、T-75（成功）01:41:33，reason 全是 `no_result_line`。成功侧恰好无害，错误侧就是误判成待审。
- 主会话已核对并**排除**两条歧途：`extractLastHeadlessResult` 本身带完整状态跑 `parseHeadlessTerminalLines`（软折行拼接是既有能力），且 `HEADLESS_READ_MAX_LINES` 为 800 行远覆盖一条 result 行（T-73 实测只占 11 行）。剩下的唯一解释是 done 触发时整行尚未落进宿主缓冲 → 修复面就是有界重试 + partial 判定 + 去重。
- D24 与 T-76 都要改 `worker/host/orca-runner.mjs`，按文件归属串行；D19 在 D24 落地前不算闭环。

### 19.4 操作面收获（派发纪律定稿）

- 仓库根 `.gitignore:93` 有 `docs/**`：往 `docs/` 追加会静默落进被忽略路径，`git status` 干净、提交里没有它。插件文档必须写全 `plugins/fleet-console/docs/…`。
- 简报字符风险按真机重新分级：**双引号与反斜杠禁用**，单引号/反引号/美元符/双横线片段可用（T-75 实证原样送达）；行首 markdown 短横摊平后是裸 `-` token，仍改列表中点。派前跑 argv 自检脚本是固定前置步骤。
- 主会话自己写文档也要避开被扫字面量：本轮编辑审计文档时，正文里的裸短横与被引用命令都改写成中文描述，防止后续子代理改这些文档时被 D25 挡住（修复已合并，但文档里不该留这种雷）。

### 19.5 基线与在飞

- 主干基线：**28 文件 / 1031 用例**全绿（主检出实跑）。
- 在飞：T-76（D22c + D23）。待派顺序：D24 → 通知故障期去重 → 首屏渲染完成计时。

### 19.6 T-77：D22b 的真机自证落空，但顺手钉死了 TUI 对照的失败位置

- 想法：用「本机没有 claude 底座」这条既有外部阻塞做免费探针——若派发后 CLI 立即失败，D22b 的新路径应在 60 秒窗口内把它判成 `dispatch_failed`。
- 结果：任务 4 秒内就 `failed`，但走的是**既有的 `launch_failed`**：`AU 1063 {message: host call "workspace.create" 失败 [action_failed]: Orca could not complete this action}`。`HEADLESS_AGENT_CLI` 只映射 `qoder-cli`，所以 `claude-code` 走 TUI 路径，插件会把 `agent` 与 `prompt` 一并交给 `workspace.create`（`worker/host/orca-runner.mjs:4` 与 `orca-host.mjs:25` 的契约：`prompt` 必须与 `agent` 同给）——是**宿主在建工作区那一步就拒绝拉起该底座**，不是命令行碎掉，也不是插件漏检。
- 修正的记录口径：此前把 F-203/TUI 正对照写成「本机派发阶段即失败」是对的，但归因含糊。现在明确为「宿主 `workspace.create` 带 `agent:claude-code` 直接 action_failed」，属宿主侧底座可用性/配置问题，插件侧行为正确（快速失败 + `needs_you` + `failed` 通知 + 无终端泄漏，因为压根没有 `launched`）。
- **D22b 的真机样本仍为零**：新路径需要「终端建起来了、但里面的 CLI 立即报错」这一中间态，而 D22 修好后正常派发不会再产生它。要拿到真机证据只能给 `fleet.createTask` 加一个诊断用的 `cli` 覆盖入参（`buildHeadlessCommand` 已支持 `task.cli`，只是产品面没暴露）。列为候选小任务，等 T-76 落地后再定，不与 D24 抢文件。

- §19.5 的待派清单变化：**通知去重不再是待派实现题**，已定位为 D26 并派出 T-78（12-09 01:50，命令 2302 字符未截断，launch 后即有 agent 活动）。待派剩 D24（等 T-76）、首屏渲染完成计时。

## 20 波 W（2026-12-09 02:00–02:13Z，D29 派发失败检测误杀）

本波由一次真机误杀触发：D22 的派发失败检测器把一条正在正常干活的 agent 判成派发失败并按 D21 关终端，任务彻底死掉。定位与取证由主会话完成，实现派 T-83。

### 20.1 D29 立项与取证

- **现象**：T-80 于 02:00:56 派发成功；02:00:57 第二条 launched 事件带非空 sessionId（CLI 已起来并建会话），终端 1468 行；02:01:18 被迁成 `failed(dispatch_failed)`，matched 为标记字面量 unknown option，excerpt 是 `parseHeadlessTerminalLines` 源码片段（生产库 audit id 1119、事件 id 2677），D21 随即关终端，autoResumeSuppressed 为真。并行的 T-81 / T-82 因已有 33 / 47 条 tool_call 被 sawAgentEvent 挡住。
- **根因一（自指）**：硬标记数组 `DISPATCH_FAILURE_MARKERS` 写在 `worker/host/orca-runner.mjs`（原 960-967 行），其中一条字面量恰是 unknown option；`classifyDispatchFailure` 只做 `line.includes(marker)`、无形态约束，于是任务一读/改该文件，终端回显的源码就命中检测器自己的标记。
- **根因二（会话证据闲置）**：`pollDispatchFailures` 只靠 sawAgentEvent 护栏（原 1380-1383），而事件入库依赖调度器 tick（默认 5000ms）；派发后头一两个 tick 可能还没有事件行，此时 launched 里的非空 sessionId 已足证 CLI 活着，护栏却形同不存在。

### 20.2 修复（T-83）

| 项             | 口径                                                                                                                                                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 会话硬护栏     | 取本回合最后一条 launched 载荷，sessionId 非空即跳过该任务的派发失败判定（不读终端、不产审计），优先于 sawAgentEvent（不依赖 tick 时机）                                                                     |
| 命中行形态约束 | 行 ≤200 字符，且行首 CLI 名/报错标签 + 冒号 + 报错措辞、或行首 error 报错标签、或命中 cmd/PowerShell 中文报错与 is not recognized as 本身且行首像命令名；源码/注释/测试断言里的字面量被排除                  |
| 运行期开关     | `FLEET_CONSOLE_DISPATCH_FAILURE_WINDOW_MS` 经 `main.mjs` 的 `resolveDispatchFailureWindowMs` 透传到 `createFleetScheduler` config；0 或负数关闭整条检测（调度器与 runner 都短路、不读终端），默认 60000 不变 |
| 测试           | 新增五类：sessionId 非空 + 源码回显不判失败且不读终端（T-80 复现）、长行/无形态不判失败、真实报错仍 cli_error、窗口 0 不调探针不迁 failed、既有 prompt_returned / allowPrompt 静默期不破                     |

- **自指为何挡住自我派发**：检测器的标记字面量就在它要修的同一个文件里。旧 worker 跑旧检测器时，子代理一读/改 `orca-runner.mjs`，终端回显就触发旧检测器命中——修复活会杀死自己。本轮靠派发纪律绕过：派发后头 60 秒内不读该文件、不跑回显它的全量测试，等默认观察窗口关闭再动手；治本靠本次的形态约束与会话护栏。
- **基线与交付**：插件线 28 文件 / 1057 用例全绿（1049 → +8）；改动限于 `worker/host/orca-runner.mjs`、`worker/scheduler/fleet-scheduler.mjs`、`worker/main.mjs` 及各自测试与本文档；不动 D21 关终端、D22c 文件通道与 D26 通知实现。
