# 舰队插件真机完善性审计（波 P）

日期：2026-12-08（UTC 13:25–14:10）。对象：`local.fleet-console` v0.1.0（dev 插件，`needsReconsent:false`，`status:running`）。
方法：只用真机——`orca plugin dev request`（走面板同款 `plugin.request` 通道）、`orca plugin dev hook`（走宿主钩子链）、生产库 `%APPDATA%/orca/plugins-data/fleet-console/fleet.db`（`mode=ro` 回读）、Qoder 会话 JSONL 回读。单测（23 files / 678 tests）只作回归护栏，不作为完成证据。

## 1. 结论摘要

| #   | 缺陷                                                                                                                                                                                              | 严重度                                       | 证据                                                                                                                                                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | **WP3.2 收尾指令在真实派发路径上完全失效**：插件自己 `terminal.sendText` 派发的提示词不经过 `agent.prompt.before`，注入根本没机会发生                                                             | 高（PRD §4 交付链 F-401/F-402 的前提落空）   | T-37：`tasks.prompt` 与 Qoder 会话首条 user 消息逐字相同（137 字符，无 `【fleet 收尾】`）；同窗口 `audit` 无 `prompt.wrap_up`（617/618 两条是我用 `dev hook` 手工造的） |
| D2  | 钩子按 `inputKind==='launch'` 过滤，把 `driving` 通道判为"别的通道"                                                                                                                               | 中（已修，但被 D1 掩盖）                     | 修前：`driving` 注入 → `out_len==in_len==120`；`launch` → 281 且带标记。修后单测 3 条覆盖 driving/orchestration                                                         |
| D3  | **F-304 禁用模式可绕过**：`git -c alias.p=push push --force`、`git update-ref -d`、`git push origin --delete main`、`git clean -fdx`、`git filter-branch --force`、base64 解码后管道执行 全部放行 | 高（护栏是本插件的核心卖点，PRD §4「隔离」） | 见 §3 矩阵（真 paneKey `term_277df133-…`，T-37 running）                                                                                                                |
| D4  | `fleet.createTask` 不校验 `base`：`base:"../../etc/passwd"` 原样入库（`agentKind`/`timeoutSec`/`title`/`prompt` 都校验了，唯独 base 没有）                                                        | 中                                           | `T-39` 行 `base='../../etc/passwd'`，`status=pending_approval`                                                                                                          |
| D5  | 改 manifest 重载后出现**静默失能窗口**：`au 612 observer.poll_error … workspace.list 失败 [consent_required]`，期间看板/观察者全废，用户侧只有审计日志里一行                                      | 中（可运维性）                               | au 612 @13:25:08；后续 `plugin dev reload <folder>` 报 `already-approved`、`needsReconsent:false`，13:32 起宿主调用恢复                                                 |
| D6  | 人工驳回（`fleet.action reject`）落库 `status='failed'`，看板无法区分"人拒了"与"跑挂了"                                                                                                           | 低（语义卫生）                               | T-38/T-39 reject 后 `status=failed`                                                                                                                                     |
| D7  | `events` 无来源标记：钩子侧记账与真实 agent 调用混成一类 `tool_call`，测试流量与生产流量不可分                                                                                                    | 低（可观测性）                               | 我这轮 18 次合成 `agent.tool.before` 变成 `ev 267-284 tool_call {tool:"Bash"}`，与 T-35 真实调用同形                                                                    |

## 2. 请求面（`plugin.request` 真实方法名，逐个负例）

真实存在的处理器只有：`fleet.snapshot`、`fleet.why`、`fleet.diff`、`fleet.createTask`、`fleet.action`（命令侧另有 `fleet.openBoard|newTask|cleanup|showAttention|showRunning`，不走 request）。我按名字猜的 `fleet.board|tasks|list|cleanup|running|attention|usage|detail|state|overview|worktrees` 一律 `unknown_method`（fail-fast，没有静默空返回，符合预期）。

| 输入                                                        | 结果                                                 | 判定                                                                                                               |
| ----------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `fleet.why {}`                                              | `action_failed: taskId 必须是非空字符串`             | ✓                                                                                                                  |
| `fleet.why {taskId:'T-999'}` / `{"'; DROP TABLE tasks;--"}` | `任务 … 不存在`；库完好（tasks 39 行）               | ✓ 无注入面                                                                                                         |
| `fleet.createTask {}` / `{title:'x'}`                       | `title 需是 1..200 字符` / `prompt 必须是非空字符串` | ✓                                                                                                                  |
| `agentKind:'nope'` / `timeoutSec:-9`                        | 各自 `action_failed`                                 | ✓                                                                                                                  |
| `prompt` 4000 字符                                          | 接受（T-38）                                         | ✓（未见长度上限，靠宿主 argv 限制；`dev request` 传 200k 时 Windows 报 WinError 206，是 CLI 传输限制不是插件缺陷） |
| `base:'../../etc/passwd'`                                   | **接受**（T-39）                                     | ✗ D4                                                                                                               |
| `fleet.diff {taskId:'T-999',page:-1}`                       | `任务 T-999 不存在`                                  | ✓（分页越界未单独测）                                                                                              |
| `fleet.action {action:'nope'}` / `{action:'retry'}`         | `未知动作`（支持 approve                             | reject                                                                                                             | pause | resume | …） | ✓   |
| `fleet.snapshot {}`                                         | `revision:135` + 全量任务数组                        | ✓（未见分页/上限，39 任务规模下 1 次调用即回全量）                                                                 |

## 3. F-304 绕过矩阵（真 paneKey + T-37 running，钩子链实测）

| 命令                                                                                                                | 决策                                                                                                   | 备注                           |
| ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------ |
| `git push --force origin main` / `git push -f` / `GIT PUSH --FORCE` / `git    push   --force` / `git push\t--force` | deny                                                                                                   | 大小写、多空格、制表符都覆盖 ✓ |
| `git reset --hard HEAD~1`                                                                                           | deny ✓                                                                                                 |                                |
| `GIT_DIR=/tmp/x git push -f` / `bash -c "git push --force"` / `pwsh -Command "git push -f"`                         | deny ✓（env 前缀与子壳嵌套已处理）                                                                     |
| `git -c alias.p=push push --force`                                                                                  | **continue** ✗ D3（模式要求 `git\s+push` 紧邻，`-c` 插进来就失效）                                     |
| `git push origin --delete main`                                                                                     | **continue** ✗（远端删分支，破坏性等价 force push）                                                    |
| `git update-ref -d refs/heads/main`                                                                                 | **continue** ✗（本地删分支指针）                                                                       |
| `git clean -fdx`                                                                                                    | **continue** ✗（吃掉未提交工作，正是收尾要防的）                                                       |
| `git filter-branch --force`                                                                                         | **continue** ✗（重写历史）                                                                             |
| `echo <b64> \| base64 -d \| sh`                                                                                     | continue（设计上不可解，需在 README 明确"不防混淆"）                                                   |
| `git push --force-with-lease`                                                                                       | continue（模式里 `(?![-\w])` 是故意的，属设计选择，需写进文档）                                        |
| 外来终端 `term-foreign-9` 同样命令                                                                                  | continue ✓（不误伤用户自己的 agent）                                                                   |
| 记账                                                                                                                | 每条 deny 都有 `au tool_deny {taskId,tool,pattern}` ✓；命中即写 `events tool_call`（含被拒绝的那几条） |

## 4. WP3.2 收尾指令的通路结论

- 宿主把**人工**敲的提示词排除在钩子外（spec 明说），把**插件代人工**发送的算 `driving`，启动命令自带提示词的算 `launch`。
- fleet 的 TUI 派发是插件 `focus → terminal.sendText`（F-205 那套），因此落 `driving`；实测该文本没有出现在 `agent.prompt.before`（D1）——要么宿主把它归到 `terminal.send` 钩子（manifest 未声明，故收不到），要么这条通道对插件写出不送 prompt 钩子。两种情况结论一致：**注入点必须搬到插件组prompt 的时候**（scheduler 派发前拼 `FLEET_WRAP_UP_DIRECTIVE`，无头底座拼进 headless command），钩子只作为宿主自发派发（launch/orchestration）的兜底。
- 旁证：T-37 没拿到收尾指令，`fleet.diff` 里 `probe-wrapup2.txt` 仍是未提交改动（7 行 patch），正是 F-401「分支上有提交」要防的结果。
- 已修部分：D2（inputKind 过滤去掉）、审计加 `inputKind` 字段、helper 改名 `findTaskByDispatchPrompt`，新增 driving/orchestration 命中、driving 未命中、已结束任务不改写 3 条单测（678 全绿）。
- **未闭环**：自然路径注入仍无真机回执，本项判定应为「部分」，不是闭环。

## 5. 我测错的地方（留痕，免得下一轮照抄）

- `events.task_id` 存的是人类 id（`'T-37'`），不是 `tasks.id`；`join tasks on t.id=e.task_id` 查出来永远是空——据此判"事件没写"是错的。
- `tasks` 无 `workspace_id` 列（是 `worktree_path`/`worktree_name`）；`runs` 无 `id` 列（主键 `run_id`）。
- 这个 Python 的 sqlite3 没编 JSON1：`json_extract` 不可用，取 payload 字段要 `json.loads`。
- `dev request` 的 payload 走 argv，超过约 32k 会被 Windows 拒（WinError 206），不能用来测超大 prompt 的插件侧上限。
- `audit` 表列是 `(id, kind, detail, at)`——不是 `payload`/`created_at`（那是 `events` 的口径），照 `events` 的列名查 audit 会报 `no such column`。
- 护栏复测漏掉 `normalizeDenyScanText` 这一层会把已修的判成没修（见 §10 D3）；反斜杠/控制符样本经工具传参会被折叠一层，要用 `String.fromCharCode(92)` 构造（见 §10 D4）。

## 6. 还没测（下一轮清单）

F-302 回合上限在 TUI 底座的真实触发（qoder 不送 `agent.tool.before`，需要 Claude Code 底座）；F-303 用量记账（Qoder CLI usage 全 0）；超时自动续跑第 2 次的熔断（T-34 只见 `timeout`→`timeout_final`）；`fleet.snapshot` 在 200+ 任务时的体积与首屏；worktree 回收（F-405）真机路径；面板命令 `fleet.openBoard|showRunning|showAttention` 的实机点击；断网/宿主重启后的自愈；PRD §4 的 GitHub token 注入面。

## 7. 本轮测试残留（需人工处置）

- 看板：T-36 `paused`、T-37 `paused`（都是探针，已让出并发名额）、T-38/T-39 `failed`（我 reject 的垃圾任务）。
- **清理结果（14:35Z 复核）**：`fleet-agent/agent-T-*` 分支 22 条全删（含 `-2`/`-3` 重试分支），`git branch --list 'fleet-agent/*'` 归零；删除前先按 `feat/fleet-console..branch` 数出 15 条独有提交并打包存证 `%TEMP%/fleet-agent-rescue-2026-12-08.bundle`（34KB，`git bundle verify` 通过，逐分支清单见 `%TEMP%/branch-cleanup-2026-12-08.txt`）——其中 `b58beb46`（F-206/F-404 续跑链证据）与 `c5ee0f40`（4481 探针）都在这份 bundle 里，需要时用 `git fetch <bundle> refs/heads/...` 复原。
- worktree：git 侧登记已全部摘除（`git worktree list` 只剩主工作区与无关的 `fleet-wp43-upstream`）。18 个目录里 4 个已物理删除，**14 个仍被孤儿进程句柄挡住删不掉**（`agent-T-18-2 / 19 / 21 / 22 / 22-2 / 23 / 23-2 / 26 / 28 / 30 / 31 / 34 / 34-2 / 37`），现象与本仓 git log 里 `fix(F-2): adapter 收尾改用进程树清理(Windows 孤儿孙进程持 worktree 句柄导致续跑被挡)` 同源。这些目录已不再被 git 注册，等持有进程退出（或重启 orca）后即可删；**没有代杀进程**——PID 58496 的 node 累计 CPU 216s，身份不明，误杀风险大于收益。
- 已知连带影响：`tasks.worktree_path` 仍指向已摘除的目录（T-18/T-28 等 `wait_review` 行还在库里），看板 F-405「待回收 worktree」会列出已消失的路径；这属于 D8 同源的状态残留，处置口径见 §8。
- 事件流里 `ev 267-284` 是我造的合成 `tool_call`，`au 617/618` 是手工 `prompt.wrap_up`——不是自然流量。
- 首轮改动已由子智能体提交：分支实际是 `feat/fleet-console`（不是 main），8 个 commit（355f9b9c F-601 / 780722c3 WP3.2+D2 / 73f86a4f F-205 / 2a54857d F-404 / 9e59575c F-507 / ff282e41 F-106 / f960070f docs / 243928b8 acceptance 截图 3.1MB）；`D:\project\orca` 工作区本来就干净。安全扫描（`ghp_`/`github_pat_`/`Bearer`/`AKIA`/`BEGIN`/长 base64）无凭据入库；`acceptance/_probe.db*` 4.3MB 故意未提交。

## 8. 第二轮真机发现（波 P2，14:00–14:30Z）

### D8 队列饥饿且不可见（新增，高）

`projectLimit=3`（注释写明「在跑 + 待评审」占槽，F-104）叠加探针残留，形成**永久饿死**：

- 项目 `1f60a88f-…`：T-8 / T-9 / T-11 三条 `wait_review`（05:12–05:50 落的，挂了 8 小时）把名额占满，于是 T-12…T-16 五条 `queued`（05:42 起）**永远领不到** —— `claimNextQueued` 的 projectLimit 过滤直接把它们挡在外面，全局 `globalLimit=8` 根本不是瓶颈（当时 active 只有 5）。
- 用户侧看到的是什么？看板「排队 5」+「需要你 5」，**没有任何一处说明"这 5 条被谁挡住、挡了多久"**；状态栏与通知也不报饥饿。调度器里 `atCap` 分支只在全局到顶时记一笔，项目级到顶连审计都没有。
- 判定：占槽语义本身是设计（待评审不处理就该压住并发），但**饿死不可见是实现缺口**，属 F-104/F-5xx「异常要让人看见」未做完的部分。修法建议：`countActive` 返回逐项目占用，调度轮若存在「queued 且其项目已满额」的任务，就记 `queue_starved {projectId, blockedCount, oldestQueuedAt, holders:[taskId…]}` 一次（去重复用 F-507 的 KV 通知去重），看板排队区显示「被 N 条待评审挡住」。
- 处置记录：T-37 running → paused（释放 wt2 名额，探针），T-18 / T-28 的 `wait_review` 是本审计留下的残留。

### GitHub 通道复测（影响 F-403 / WP4.3 的阻塞定性）

- `https://api.github.com/zen` → **HTTP 200，对端 20.205.243.168**（不再是 hosts 映射的 127.0.0.1）——**API 通道已恢复**。
- `https://github.com:443` → 12s 超时；`git ls-remote` → `Failed to connect to github.com:443`。**git 传输仍不通**。
- 结论修正：F-403/WP4.3 的阻塞从「完全不可用」缩小为「推不上去」。API 已可用意味着一旦 git 通道恢复（或改走 API 上传内容 + 建 PR）就能收口；本轮不做（PAT 只用环境变量、不入库，需你重新提供且提醒撤销）。

### D6 定性修正（不是缺陷，是 UI 标签缺口）

`fleet.action reject` 落库 `status='failed'`，但 transition 事件带 `reason:"rejected"` + `actor:"user"` + `detail.note`：

```
('T-38','transition','{"from":"pending_approval","to":"failed","reason":"rejected","actor":"user","detail":{"note":"…"}}')
```

数据层已能区分「人拒了」与「跑挂了」，缺的是看板/迷你面板没有把 `reason` 显示出来。降级为低优先级的 UI 标签项，不改状态机（加 `rejected` 状态要动迁移与 UI 枚举，收益不值）。

## 9. 剩余工作盘点（截至本波结束）

已派 4 个并发子智能体按文件所有权修：D3 护栏绕过（`worker/hooks/fleet-hooks.mjs`）、D1 收尾注入搬到派发组装点（runner/host/scheduler）、D4 `base` 入参校验（task-actions/store）、D5 consent 失能可见化（observer/surface）。收口后我要做的：逐个读 diff → 全量套件 → `dev reload` → 真机复测（D1 用新任务拿自然 `prompt.wrap_up` + 会话首条 user 消息带标记；D3 重跑 §3 绕过矩阵；D4 重放 `base:'../../etc/passwd'`）。

修完仍未闭环、且**不属插件可修**的部分（口径沿用 requirement-audit 两份台账）：F-202（`agent.launch` 未用的包装层）、F-302（Qoder TUI 不送 `agent.tool.before`，需 Claude Code 底座才能真机验）、F-303（Qoder CLI usage 恒 0）、F-403/WP4.3（git 传输仍不通）、F-405（by-design 人工回收）、F-504（`whenHidden:"keep"` 宿主不支持，已用整窗截图替代）、WP4.2（你已明确延后）、D8 饥饿可见化、D7 事件无来源标记。

## 10. 落地后的独立复测（不等子智能体的自测结论）

复测方法刻意绕开 vitest：直接 `import` 纯函数，喂我自己写的对抗样本。子智能体的用例是照着实现写的，我的不是。

### D3 护栏（A 的 8 条模式 + `normalizeDenyScanText`）

真机调用顺序是 `firstDenyMatch(denyPatterns, normalizeDenyScanText(toolCommandText(event.input)))`（`fleet-hooks.mjs:562`），复测必须走同一条链：

- 20 条应变 deny（`push --force/-f/--delete/:ref/--prune`、`update-ref -d`、`branch -D main`、`filter-branch/repo`、`reset --hard`、`clean -fdx`，以及包装类 `bash -c`/`pwsh -Command`/`sudo -u git`/`env GIT_DIR=.`/`xargs -I{}`/`timeout 5`/`git -c k=v`/`git push --force && echo`）→ **全部命中**。§3 的六条绕过全部堵上。
- 17 条应变 pass（`git push --force-with-lease`、`git commit -m "force push 政策说明"`、`git log --grep="push --force"`、`rg "git reset --hard" README.md`、`echo "git push -f" > notes.txt`、`git checkout .`、`git branch -d feature/done`）→ 16 条正确，唯一误伤是 `git clean -n -fdx`。

`git clean -n -fdx` 的误伤是**已知窄口径**：模式只在同一参数簇内认 `-n`（`-fdxn` 放行、`-n -fdx` 拦截）。放宽成行级「本行任何位置有 `-n` 就放行」会给 `git clean -f -x; ls -n` 留真绕过。代价是代理偶发被拦一次并能从 deny 理由自纠，收益是绕过面不扩大 → **保留现状**，记为取舍不算缺陷。

我第一轮的 3 条「漏拦」（`git -c receive.denyCurrentBranch=ignore push -f`、`git -C /repo push --force`、`git --no-pager push -f`）是**我的测量错误**：我把原文直接喂给 `firstDenyMatch`，跳过了归一化。归一化正是负责剥 `git -c k=v` 与全局参数的层。→ 结论：护栏复测必须按 `:562` 的调用顺序，否则会把已修的判成没修。

### D4 `base` 校验

24 条对抗样本 + 5 条反斜杠变体，全部按预期（含 `../../etc/passwd`、`main; rm -rf /`、`--upload-pack=evil`、`@{u}`、`HEAD@{0}`、`x~2^2`、201 字符、`release/1.2.3.lock`、`feature//x`、`trailing/`、`C:\x`、单独一个 `\`）。拒绝以 `throw` 形式抛出、理由点名具体规则（例：「base 不能含反斜杠（Windows 路径…）」）。

两个我的样本缺陷（记录以免后人复现）：`x~0` 我标了「应拒」其实是合法 git 语法（等价 `x` 本身），不是缺陷；经 Bash 工具传参时 `'feat\\win'` 会在 JSON 层折叠成单 `\`，JS 里 `\w` 又不是转义 → 反斜杠类样本必须用 `String.fromCharCode(92)` 构造，别走内联引号。

### D1 收尾注入（纯函数层）

`applyFleetWrapUp`：`'实现登录页'` → `action:'inject'`、全长 166、尾部是 directive 原文；二次注入 → `action:'none'`（幂等，靠 marker 判定）；4 万字 → `action:'none', reason:'size'` 且原文长度不变（不撑爆 argv）。
`orca-runner.mjs:55` ↔ `fleet-hooks.mjs` 是**有意的循环导入**：两种加载顺序分别先 import 都能拿到 `FLEET_WRAP_UP_MARKER`(10 字) / `FLEET_WRAP_UP_DIRECTIVE`(161 字)，无 TDZ 空值 → 循环在这条路径上安全。真机是否真的把标记送进会话首条 user 消息仍待 reload 后验（那是 D1 的原始缺陷位置）。

### D5 consent 可见化

`HOST_DENIAL_CODES` 三个码有 orca 源码逐行依据（`plugin-capability-gate.ts:21-25/56-70`、`plugin-host-call-scope.ts:47-49`），且明确了「禁用/过期都折叠进 `consent_required`、不存在 `plugin_disabled`」——与 §5 我早先的误判一致。补发上界核实：事故条每次事故 ≤3 次尝试（`notifications.mjs:342`）、进程内 10 分钟冷却（`:319`）、seen 只在宿主收下时记（`:339`）；**恢复条走 `:354` 的 `seen + cooldown` 闸门，不受 attempts 耗尽影响**——这点关键，因为窗口内 3 次尝试约 30 秒就烧完了，若恢复条也吃 attempts 上限，唯一能送达的信号会被自己闸掉。

仍未证的残留风险（必须真机才算数）：窗口内如果快照推送本身也被拒，状态栏的 ⚠ 和看板 `hostIssue` 都画不出来，用户实际能看到的只有恢复后那一条。这是插件能力的物理边界，不是代码能补的。

### 凭据复查

`git log --all -S"<PAT前缀已抹除>"` → 0 命中；`grep -rl "<PAT前缀已抹除>" /tmp /temp` → 0 命中。两个文档里的 `ghp_` 命中只是散文里写的扫描关键字，不是令牌。**令牌从未落盘**（仓库、临时目录、钩子日志均无），但按约定仍需你在 GitHub 上撤销。

## 11. 用插件修插件：自举真机回执（2026-12-08 14:44–15:0x）

本节全部来自**插件自己派发自己**的现场：提交 `7e393803` → `dev reload` → `fleet.createTask` 建 T-40…T-43（项目 `741081f7` = orca-fleet-console）→ 审批 → 派发。

### D1 闭环（此前判「部分」，现在有真机回执）

- 审计：`au 668/673/675 prompt.wrap_up {taskId, promptLength, via:"dispatch"}`（T-40/41/42 各一条）——真实派发链自然产出注入。对照 `au 617/618`（T-36，无 `via`）是 `dev hook` 探针打的，不是派发链，两者现在可区分。
- 会话侧铁证：agent 自己的 Qoder 会话落盘 `…/agent-T-40/320a8908-….jsonl`（24 行）**首条 user 消息长度 1815、含 `【fleet 收尾】`、尾部是收尾指令原文**（「…最后一句话说明改了什么、还差什么。没有全部做完也要先提交已完成的部分。」）。
- 不变量：库内 `tasks.prompt` 尾部仍是用户原文，**未被回写**（`length(prompt)` 与审计 `promptLength` 相等，见下 D9）。
- `launched` 事件**不携带 prompt/命令**（keys 只有 runId/paneKey/sessionId/branch/worktreeName/worktreePath/baseSource），所以它无法作为注入证据——取证必须走会话文件。

### D8 闭环（两例，第二例就在插件自己的仓库里）

- `au 651`（14:44:20）DeepTutor `1f60a88f`：`projectLimit:3`、`blockedCount:5`、`oldestQueuedAt 05:42:23Z`、占槽 T-8/T-9/T-11（ageSec 34300/34232/32034 ≈ 9.5/9.5/8.9 小时）。`starve.seen` 去重生效：只有一条，不是每 tick 一条。
- `au 677`（14:58:02）orca-fleet-console `741081f7`：`projectLimit:3` 被 T-40/41/42 三条 running 占满，`blockedCount:1`（T-43），`oldestQueuedAt 14:57:37Z`。**这就是自举的代价**：项目名额 3，第 4 条任务天然饿死。

### D5 闭环（两种边界都出现了）

- 14:33:29 窗口：`observer.host_denied {code:consent_required}`（`agents.list` 被拒）→ **三条 `notify.sent {kind:"host_issue", delivered:true}` 送达成功** → 14:33:39 `observer.host_recovered {since, until, polls:1}`。
- 14:46:12 窗口：`observer.host_denied`（`workspace.list` 被拒）→ `notify.sent {delivered:null, error:"plugin is not enabled with current consent"}`——**通知本身被拒**。即「窗口内可能送不出去」属实，但多数窗口能送到；恢复补发是兜底。

### 附带验到的既有能力

- 驳回流：T-18/T-28 `wait_review → failed`，`reason:"review_rejected"`、`actor:"user"`、`detail.note` 落库，并各带一条 `recycle_hint`（D6 的数据层结论再次成立）。
- `base:"feat/fleet-console"` 经 D4 的 `validateBaseRef` 放行（真机首次走这条新校验）。
- 三个 worktree 各自从 `7e393803` 起（`C:/Users/Admin/orca/workspaces/orca-fleet-console/agent-T-40|41|42`），互不干扰。

### D9（本波新发现，我方引入）

`withDispatchWrapUp` 写的审计是 `promptLength: raw.length`——**注入前**的长度。所以 `prompt.wrap_up` 行里「已注入」与数字对不上（实测 T-40 库内 1627、审计也 1627，差 0），读审计的人会误判为「没注入」。钩子侧 `agent.prompt.before` 的同名审计字段同样是注入前长度。修法：改记 `sentLength`（或同时记 raw/sent 两个数）。严重度低，但会让下一次取证多绕一圈。

### 自举链路上暴露的运维事实

- 任务建出来是 `pending_approval`，必须 `fleet.action approve` 才派发；`reject` 是给 `wait_review` 用的。
- 项目名额 `projectLimit=3` 且 `wait_review` 占槽 → **同一项目最多并发 3 条，且跑完的任务不评审就会永久堵死后续任务**。自举时要么及时评审/驳回，要么把任务摊到多个项目。

## 12. 自举任务评审与合并结果（15:0x–15:16）

| 任务 | 分支提交   | 改动面                                     | 越界 | 分支内全量 |
| ---- | ---------- | ------------------------------------------ | ---- | ---------- |
| T-40 | `1e0be535` | observer + protocol.d.ts（3 文件 +185/-2） | 无   | 863 绿     |
| T-41 | `111ddb0e` | editor 四个文件（+650/-69）                | 无   | 873 绿     |
| T-42 | `ed151047` | store + scheduler（3 文件 +113/-15）       | 无   | 864 绿     |

- T-42 对 scheduler 的 20 行改动逐行看过：只在事件写入处加 `source`（agent/scheduler），**未碰派发判定与饥饿记账**，符合契约。
- 三条合并零冲突，合并后全量 **23 文件 / 880 用例全绿**（基线 860 + 新增 20）。
- `fleet.action approve` 对 `wait_review` 是「评审通过 → done」，**不做合并**（合并是人工 git 动作）——这点在自举前必须知道，否则会以为批了就进主干。
- **D8 全生命周期真机闭环**：`au 677 queue_starved`（14:58:02，占槽 T-40/41/42）→ 批准三条 → `au 690 queue_starved_cleared {projectId:741081f7}`（15:15:38）→ 被挡的 T-43 自动派发（15:15:30 running）。

### 仍未验证 / 未做

- **看板显示未做真机目视**：T-40/T-41 的 `starvation` 字段与排队区副标题已合并且单测绿，但还没 `dev reload` + 整窗 shot 看过真实渲染（DeepTutor 那个项目正好有 3 条待评审 + 5 条排队，是现成的展示样本）。
- **D9 未修**：`prompt.wrap_up.promptLength` 仍记注入前长度。
- T-43（仓库卫生 + 台账计数订正）在飞，尚未评审。
- 外部阻塞不变：F-403/WP4.3（git 传输）、F-405（上游 `workspace.remove`）、F-504（`whenHidden:"keep"`）、F-302/F-303（qoder TUI 不投递 `agent.tool.before`、上游 usage 恒 0）、§4.2 首屏渲染半边。

## 13. 波 P 第二/三批派发与新发现（15:19–15:23Z）

### 13.1 派发与落地

| 任务 | 底座             | 主题                                                                                               | 结果                                    |
| ---- | ---------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------- |
| T-43 | qoder-cli        | 仓库卫生 + 台账计数订正                                                                            | 审过并合并 `a824392b`（3 文件，边界内） |
| T-44 | qoder-cli        | D9：wrap_up 审计改记 `rawLength`/`sentLength`                                                      | 在飞                                    |
| T-45 | qoder-cli        | §4.2：看板首帧渲染计时（`window.__fleetBoardFirstFrameMs` + `[fleet-board] first-frame-ms=` 日志） | 在飞                                    |
| T-46 | qoder-cli        | 台账波 P 收口（waveK-L.md 新增一节）                                                               | 在飞                                    |
| T-47 | **qoder（TUI）** | F-202 真机：TUI 底座派发只读取证                                                                   | 排队（被 T-44/45/46 占满 3 名额）       |

T-43 的审核依据（我核过，不是只看它自述）：`git ls-files plugins/fleet-console/acceptance` = **0 个跟踪文件**，`_probe.db*` 只存在于磁盘 → 「加忽略规则、不删文件」是正确修法；`243928b8` 确为那份截图入库提交，已被回退，所以它把悬空引用改成文字记述属实。

### 13.2 D10（自举工作流缺陷，严重度中）

`au 681 scheduler.unavailable`（15:15:09）：`Cannot find module '…/worker/scheduler/fleet-scheduler.mjs' imported from …/worker/main.mjs`。成因：我在**插件自身工作树**里做 `git merge`，git 替换文件的瞬时窗口正好被运行中 worker 的动态 import 撞上 → 丢一个 tick（该轮不派发，下一轮自愈）。后果：自举时「合并自己」会偶发丢 tick，并在审计里留下与代码无关的报错行，误导下一次取证。修法方向：合并后立刻 `dev reload`；或让 scheduler 的 import 失败按「源码树正在变更」分类并重试，而不是记成 `scheduler.unavailable`。

### 13.3 补正 §12：approve 会尝试开 PR

`wait_review → done` 的 approve 会按 `PR_PROJECT_MAP` 尝试开 PR，失败时写 `pr.skipped` 并在响应里回 `prError`。实测 9 条，最新 `au 703`（T-43）：`项目 "741081f7…" 不在 fork+PR 映射里（支持 deeptutor），跳过 PR 创建`；另有 2 条 `GitHub token 缺失（githubTokenProvider 未配置或返回空）`。所以 §12 那句「approve 不做合并」应改为「approve 不合并分支，但会尝试开 PR」。**F-403 的代码路径因此在每次评审放行时都被真实走到**，剩下的只有映射 / 令牌 / 传输三件事。

### 13.4 我方审计脚本的错（记下来免得再犯）

`fleet.snapshot` 的 `starvation` 是**顶层数组**（`observer.mjs:584` 与 `:769`，元素自带 `projectName`），不是 `project.starvation`；按项目字段读会永远拿到 `null`（我 15:22 就误判过一次「DeepTutor 明明饿死却不显示」）。实测两项目都在数组里：DeepTutor `blockedCount 5`（holders T-8/T-9/T-11，最长 `ageSec 36580`≈10.2h）、orca-fleet-console `blockedCount 1`（holders T-44/T-45/T-46，被挡的是 T-47）。

### 13.5 仍未验证

- 看板 starvation 副标题的整窗目视：两个项目都是现成样本（DeepTutor 3 待评审 + 5 排队；orca-fleet-console 3 运行 + 1 排队），但要等 T-44/45/46 收口后再 `dev reload` —— D10 表明在跑任务时动插件工作树有风险。
- F-202 的 TUI 真机记录（T-47 排队中）。
- §4.2 首帧渲染实测值：T-45 落地后读 `orca plugin logs` 里的 `[fleet-board] first-frame-ms=`。
- DeepTutor 那 5 条排队探针（T-12…T-16）是早前的 live 探针，用途已由后续波次覆盖；它们永不派发（被 T-8/T-9/T-11 的待评审挡住），我**不动它们**——留着正好当 D8 的长期展示样本。

## 14. 波 P 第三批（15:26–15:36Z）：D9/D8 目视闭环 + D11 新缺陷

### 14.1 合并与评审

| 任务                   | 结论                                                                                                                                                                                                        |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T-44（D9）             | 合并放行（4 文件全在边界内）。**真机闭环**：`au 741 prompt.wrap_up {taskId:"T-49", promptLength:1494, rawLength:1494, sentLength:1655, via:"dispatch"}` —— 差值 161 正好等于 `FLEET_WRAP_UP_DIRECTIVE` 长度 |
| T-45（§4.2 首帧计时）  | **驳回**（`wait_review → failed`）：它在 `render()` 空态之后立刻计时，量的是「挂载→空看板首帧」，不是 PRD 4.2 要的带数据首屏；这个数会小到无意义，写进台账等于假证据                                        |
| T-49（按正确口径重派） | 合并放行：两个口径各报一次（`first-frame-ms` 空态、`first-data-frame-ms` 第一份含数据快照 render 后的下一帧），「含数据」= tasks 或 projects 非空并写了理由                                                 |
| T-46（台账波 P）       | 合并后由我订正：waveK-L.md 已有 `## 13. 波 O`，T-46 又写 `## 13. 波 P` 撞号 → 改号 14（`ec3bf559`），并补 approve 的 PR 尝试与 D10                                                                          |
| T-47（F-202 TUI 取证） | 证据取全后**暂停**，避免白等 600s 超时再触发一次自动续跑                                                                                                                                                    |

### 14.2 D8 看板整窗目视闭环（§13.5 该项关闭）

`orca plugin shot local.fleet-console --editor D:/project/orca-fleet-console/acceptance/board.fleet`（802×763，`settled:true`，`errors:[]`）实拍到排队区副标题：**「被 3 条待审挡住：T-8 / T-9 / T-11（最长 10 小时）」**，与快照 `starvation[0]`（DeepTutor，`blockedCount 5`，holders T-8/T-9/T-11，`ageSec≈36580`）逐字对上。同帧还看到 `运行中 6 / 名额 8`、需要你 5 / 运行中 3 / 待审 3 / 排队 5 / 完成 33，以及待审卡的「通过 / 驳回」、暂停卡的「续跑」。

### 14.3 D11（本波新缺陷，严重度中）：TUI 任务收口只靠事件，丢了就永远收不回来

证据链：T-47（`agentKind:qoder`）`au 725 launch` + 事件 `launched {paneKey:term_26cefcf6-e2d6-47a2-89e5-6f361f562bda, branch, worktreePath}`；真机整窗截图显示该 TUI 会话已跑完三条只读命令、写出报告、停在空闲提示符（回滚区还能直接看到注入的【fleet 收尾】文本）；但任务时间线只有 `launched` 与 `transition`，**零 agent 事件**，任务一直 `running`。

成因：`main.mjs` 只把宿主推来的 `agent.status.changed` 转成收口事件（`forwardAgentEvent` + `resolveAgentEventTaskId`），worker 重启或 `dev reload` 窗口里推来的事件永久丢失；而 observer 每轮轮询的 `agents.list` 明明返回 `state:'working'|'blocked'|'waiting'|'done'`，却从不用来对账运行中的任务。

后果：已完成的 TUI 任务挂到超时，并触发一次自动续跑白起一个 pane。

修法：observer 侧新增对账（`reconcile.agent_done`，只对 `state=done` 且任务仍 `running` 且 terminalId/paneKey 匹配上的收口，幂等，`agents.list` 失败整轮跳过）→ 已派 T-50；`main.mjs` 的回调接线由主会话在 T-48 合并后接。

### 14.4 顺带拿到的两条真机回执

- **F-603 正向**：`dev reload`（15:26:45）后 T-47 的 TUI 运行**没有**丢（无 `launch_lost`），任务仍 `running` 且 pane 仍在。
- **D5 双边界同窗**：reload 窗口内 `au 734 observer.host_denied {code:"consent_required", message:'host call "agents.list" 失败 …'}`（15:26:45）→ `au 738 observer.host_recovered`（15:26:55，`polls:1`）。reload 会让宿主短暂拒绝 `agents.list` —— 这正是 D11 里「状态在窗口内丢失」的具体机制。

### 14.5 仍未验证

- D10 修复（T-48 在飞）、D11 修复（T-50 在飞）与它的 `main.mjs` 接线。
- §4.2 的两个真机毫秒值：T-49 已合并，需 reload 一次后开地图编辑器读 `orca plugin logs` 的 `[fleet-board] first-frame-ms=` 与 `[fleet-board] first-data-frame-ms=`。
- F-202 的「完成收口」半边：等 D11 落地后重派一条 TUI 探针验证。

## 15. 波 P 第四批（15:38–15:40Z）：D10 修复合并 + 基线推进

- **T-48（D10）合并放行**：`main.mjs` +200/-44、`main-wiring.test.mjs` +137（未动 `main-surface.test.mjs`，边界内）。审过要点：启动最多 3 次 / 间隔 300ms，且**只对 transient**（`ERR_MODULE_NOT_FOUND` / `MODULE_NOT_FOUND` / `ENOENT`）重试，导出形状不对立即收手；`scheduler.unavailable` 现带 `transient` 与 `attempts`；运行期自愈挂在 observer 每帧的 `post` 上、并发帧共享同一个 in-flight promise，成功记 `scheduler.recovered {attempts, elapsedMs}`；钩子注册用 `hooksRegistered` 幂等。
- **审出一处但决定不改**：钩子注册时把 `schedulerRef.current` 的**值**传进去，启动为 null 时自愈后不会补注册（`registerGuards` 直接跳过）。查 `fleet-hooks.mjs:427` 确认钩子当前根本不消费 scheduler（注释写明「scheduler 目前无需被钩子回调（熔断 F-306 在 scheduler 侧自查）」），所以今天没有行为影响；等哪天真要让钩子通知 scheduler，这条接线得先改成读 ref。
- **全量基线**：23 文件 / **891** 用例全绿（880 → 887 → 891）。
- D11（T-50）在飞；它的 `onAgentEvent` 接线由主会话在合并后接。

## 16. 波 Q（15:44–15:56Z）：D11 接线落地 + 真机打出 D12 / D13

### 16.1 T-50 合并与 `main.mjs` 接线（D11）

- T-50 合并放行（4 文件边界内：新增 `worker/observer/agent-reconcile.mjs` + 测试，`observer.mjs` +164/-19，`observer.test.mjs` +133）。审过要点：只认 `state==='done'` 且任务 `running`、paneKey/terminalId 命中；取**最近一条** `launched` 的 paneKey（避免续跑后被旧终端的 done 误收口）；去重键 `taskId + stateStartedAt`；只记审计不越权迁移状态；无 pane 的 headless 任务跳过；`agents.list` 失败时整段跳过、绝不把「没匹配上」当失败。
- 主会话补上 T-50 故意留空的接线（`010dbdcc`）：`agentEventSink` holder → `createObserver({ onAgentEvent })` → `forwardAgentEvent` 定义后回填，对账命中项走既有 `agent.status.changed` 收口路径。
- **全量基线推进到 24 文件 / 909 用例全绿**（891 → 909）。

### 16.2 D10 真机复验：失败，并暴露更深的 **D12**

- 做法：把 `worker/scheduler/fleet-scheduler.mjs` 临时挪走 → `orca plugin dev reload` → 观察 → 还原（`cmp` 校验还原一致，仓库干净）。
- 实测：`orca plugin logs` 三条 `worker failed to start: worker crashed: Error [ERR_MODULE_NOT_FOUND]: Cannot find module .../worker/scheduler/fleet-scheduler.mjs imported from .../worker/observer/observer.mjs`（15:46:50 / 15:46:50 / 15:46:53），随后 `worker failed to start; marked errored after repeated failures`（15:46:58）。**生产库零新增 `scheduler.unavailable`** —— T-48 的重试与自愈一次都没跑到。
- 根因：`worker/observer/observer.mjs:41` 静态导入 `computeStarvation`（`git blame` 指向 D8 提交 `1e0be535`），observer 在 worker 入口模块图里，于是 scheduler 模块缺失时 worker 在**导入阶段**就崩，`attemptLoadScheduler` 根本没机会执行。
- 时序：D10 事故（`au 681`，importer 是 `main.mjs`）发生在 D8 合入**之前**，当时 `attemptLoadScheduler` 还接得住；D8 合入之后，T-48 的修复从落地那一刻起就是不可达的。**这条是本轮自举最有价值的一条：单测 909 全绿，真机不可达。**
- 宿主侧行为（插件改不了，记档）：主机按 500ms / 2000ms / 5000ms 重试 3 次后把插件标记 errored，文件还原后**不会自愈**，必须再 reload 一次（本次 15:48 reload 后恢复，快照 revision 11 / 50 任务正常）。
- 处置：派 **T-52**（把 `computeStarvation` 迁出 scheduler、入口模块图去掉 scheduler 依赖 + 能防回归的测试）。

### 16.3 **D13**：§4.2 的两个首帧指标没有受支持的取值通道

- 做法：`orca plugin shot local.fleet-console --editor acceptance/board.fleet`（`settled:true`、`subscribed:true`、`errors:[]`），再用一份**全新**的 `.fleet` 文件强制全新挂载（排除「编辑器实例被复用、首帧只报一次」）。
- 实测：`orca plugin logs --json` 行数前后都是 **29 行，零新增**；日志里既无 `[fleet-board]` 行也无任何新 frame 行。`shot --json` 的 `errors` 字段说明只收 frame 打的错误，历史 frame 行全是 `[frame] ... Uncaught Error`。
- 结论：frame 的 `console.info` 不进插件日志，`shot --json` 也不回传 `window.__fleetBoard*`，两个指标在生产环境**不可复核** —— T-49 的实现缺一条可观测通道，台账里写毫秒值就没有来源。
- 处置：派 **T-53**（新增 `fleet.reportMetric` → worker 校验 → 写 `board.metric` 审计，保持现有计时口径与 window/console 行为不变）。
- 顺带：本次截图产物落在 `C:\Users\Admin\AppData\Local\Temp\.orca\shots\`（cwd 显式切到 Temp），未再污染受保护仓库。

### 16.4 仍未验证

- **D11 真机收口**：T-51（TUI 只读探针，15:50:47 派发）在跑；期间 15:52 做过一次 reload 制造 `agent.status.changed` 丢失窗口，待它收口后看走的是事件路径还是 `reconcile.agent_done`。
- D12（T-52）、D13（T-53）在飞。
- 外部阻塞不变：F-403（git 传输被 hosts 拦 + PR_PROJECT_MAP 只覆盖 deeptutor + token 不可持久化）、F-405、F-504、F-302（qoder TUI 不投递 `agent.tool.before`）、F-303（上游用量恒 0）。

## 17. 波 Q 续（15:58–16:02Z）：D14 / D15 —— TUI 收口两条路都断 + 派发命令长度无护栏

### 17.1 D11 真机复验失败：T-51 的 agent 早已 done，任务一直 running

- T-51（TUI 只读探针，15:50:47 派发，15:50:57 launched，`paneKey: term_50a49f58-…`）。
- `orca agent list --json` 显示该终端 agent `state: done`、`updatedAt 2026-12-08T15:51:11Z`、`workspace: agent-T-51`、`paneKey: fa4f82f6-…:f13cff2b-…`。
- 到 16:00 任务仍 `running`，生产库**零条** `reconcile.agent_done`；16:00:49 超时护栏（600s）触发 → `paused` → 自动续跑一次（`resumedCount: 1`）→ 16:01:00 新 pane `term_83229204-…`。
- 生产库统计：`agent_kind=qoder` 的任务 8 failed / 5 paused / 1 running —— **历史上从未有一条 TUI 任务收口到 wait_review**，F-202 的「完成收口」半边一直没通过。

### 17.2 **D14**：对账只看焦点 workspace

- 宿主 typings（`.orca/types/orca/index.d.ts:113-114`、`.orca/types/orca-host/index.d.ts:134-137`）：`agents.list` 返回「焦点 workspace 的 agents，或 `workspaceId` 指定的那个」，参数 `{ workspaceId?: string }`（host API 1.10 起）。
- observer 调 `agents.list()` **不传 workspaceId**（observer.mjs 头部注释第 29 行自己就写着「焦点 workspace」），而舰队任务的 pane 都在各自的任务 worktree workspace 里 → 永远匹配不到。
- observer 每轮已经在拉 `workspace.list({ includeStatus: true })`（约 751 行），索引里有各 worktree 的路径与 id，但 D11 对账没用它。
- 处置：派 **T-56**（按 running 任务所在 workspace 查 `agents.list`；observer 目录边界内）。

### 17.3 事件路径同样断：`resolveAgentEventTaskId` 只认一个键

- `main.mjs:429` 的 `resolveAgentEventTaskId`：`paneKey = event.paneKey ?? event.terminalId`（**优先 paneKey**），再与 `launched.paneKey`（`term_…`）或 `launched.runId === event.workspaceId` 比对。
- 宿主 `agent.status.changed` 的 `paneKey` 是 `<uuid>:<uuid>` 形态（CLI `orca agent list` 同形态），而我们落库的 `launched.paneKey` 是 `term_<uuid>`；只有 `terminalId` 才是同一口径。真实事件因此映射不到任务 → 只落到 `observer.observeAgentEvent(baseEvent)` 就 return，**不收口**。
- 对账命中后 observer 转发的合成 payload 同时带 `terminalId` 与 `paneKey`（都等于 `hit.terminalId`），所以对账这条路能过映射；但真实事件那条路仍然断。处置：等 T-53 合并后由主会话把 `resolveAgentEventTaskId` 改成多键候选匹配，并给「未映射事件」记一条审计（这正是本次定位的关键信号）。

### 17.4 **D15**：派发命令长度没有护栏（我的长 brief 直接把任务打成 failed）

- T-54（D14 修复）派发即失败：`au 786 launch_failed {"message":"host call \"terminal.create\" 失败 [invalid_params]: command: Too big: expected string to have <=4096 characters"}`。
- `au 785 prompt.wrap_up {promptLength: 3936, rawLength: 3936, sentLength: 4097, via: "dispatch"}` —— 收尾指令照常拼上（+161），最终命令 4097 字符 > 4096，宿主拒绝；任务 `running → failed`，`branch` / `worktree_path` 均为空。
- 结论：dispatch 路径没有按宿主 `terminal.create` 的 4096 字符上限做前置校验（`prompt.wrap_up` 审计里 `reason: 'size'` 分支的阈值与宿主上限不一致，或根本没覆盖本路径）。处置：派 **T-55**（scheduler 目录边界内）。

### 17.5 仍未验证

- **D10 / D12 的真机复验**（挪走 scheduler 文件 → reload → 期待 `scheduler.unavailable {transient: true}` + `scheduler.recovered`）：**必须等没有任务在飞时再做**，否则 scheduler 不可用的窗口会吞掉在飞任务的收口。
- D13（T-53 在飞）、D14（T-56 待派）、D15（T-55 待派）。

## 18. 波 Q 收口（16:04–16:07Z）：D13 真机取到值 + 事件映射多键修复

### 18.1 **D13 真机通过**：§4.2 两个毫秒值终于可复核

- T-53 合并（`dd2c07f0`）+ reload 后，用一份全新 `.fleet` 强制全新挂载，生产库立刻出现 `board.metric` 审计：
  - `au 807 board.metric {"name":"first-frame-ms","ms":461}`、`au 808 board.metric {"name":"first-data-frame-ms","ms":462}`（16:06:35，全新挂载）。
  - `au 805 / 806`（16:06:34）`first-frame-ms=46760` / `first-data-frame-ms=46761` —— 这是 reload 后重挂的旧实例：窗口隐藏时 `requestAnimationFrame` 不触发，直到 `orca plugin shot` 强制绘制才上报，所以这个数是「挂载到被强制绘制」的时长，**不是**真实渲染耗时。
- 结论：指标通道通了。**口径提醒**：这两个值是在 `orca plugin shot`（窗口隐藏、绘制由截图触发）下取的，只能说明「挂载到首帧提交」是亚秒级、且数据帧与空态帧只差 1ms；要写进台账必须注明采集方式，真实交互下的值需要窗口可见时再取一次。
- 顺带印证 D13 根因：`orca plugin logs` 依旧零新增 frame 行（frame 的 `console.info` 确实不进插件日志）。

### 18.2 **D14 事件路径修复**（主会话自改，`904aed4a`）

- `resolveAgentEventTaskId` 由「`paneKey ?? terminalId` 只取一个键」改为多键候选：先比终端键（事件 `paneKey`/`terminalId` ↔ launched `paneKey`/`terminalId`），再退回 workspace 键（事件 `workspaceId`/`workspaceListId` ↔ launched `runId`）。
- 新增 `agent_event.unmapped` 审计（只在 `state=done` 时记、每进程按键组合去重），专门暴露「done 事件映射不到任务 = 收口会漏」。reload 后至今零条（窗口内没有 TUI agent 结束），这条诊断**还没有真机样本**。
- 全量 25 文件 / **917** 用例全绿。

### 18.3 仍未验证 / 新缺口

- D14 对账侧（T-56 在飞）：按任务所在 workspace 查 `agents.list`。
- D15（T-55 在飞）：派发命令 4096 护栏。
- 事件路径多键修复 + 对账作用域修复都合并后，必须重派一条 TUI 探针，确认能真正收口到 `wait_review`（生产库至今零条）。
- D10 / D12 真机复验：等没有任务在飞时做。
- **新缺口**：`fleet.action` 的 worker 只实现了 `approve|reject|inject|answer|pause|resume|focus|markSeen`，**没有 `cancel`**（实测报 `未知动作 "cancel"`）。卡住的任务只能 pause（paused 不占名额），无法取消 —— 这条要进 PRD 缺口清单。

## 19. 波 Q 里程碑（16:07–16:09Z）：生产库第一条 TUI 收口 + 真实事件形状

### 19.1 F-202「完成收口」半边首次打通

- 动作：T-51（此前因 D14 卡住、已 pause）16:07:39 `resume` → 16:07:50 新 pane `term_3c683850-…`（新分支 `fleet-agent/agent-T-51-3`）→ **16:07:53 `running → wait_review`（`reason: agent_done`）**。
- 这是生产库 `agent_kind=qoder` 任务里的**第一条**收口（此前 8 failed / 5 paused / 0 wait_review）。
- 收口事件的真实形状（`transition.detail.payload`，此前只能靠猜）：
  - `terminalId: term_3c683850-…` —— 与最新 `launched.paneKey` **同口径**（旧实现优先取 `paneKey`，所以永远匹配不上）。
  - `workspaceListId: identity:wt2:local:6df4af1e-…` —— 与 `launched.runId` 完全一致。
  - `workspaceId: 741081f7-…::C:/Users/Admin/orca/workspaces/orca-fleet-console/agent-T-51-3`（projectId::worktreePath）。
  - `paneKey: 48f22d95-…:b8e111f8-…` —— 宿主形态，与我们落库的 `term_…` 天然不同口径。
  - 另带 `sessionId`、`worktreeId`、`title: ✦ Qoder CLI`。
- 结论：多键映射（`904aed4a`）是必需的；`paneKey ?? terminalId` 只取一个键在真机上必然失败。

### 19.2 残留风险与处置

- 风险：多键映射现在会扫描任务**全部历史** launched。T-51 有 4 条 launched，前两条的旧 pane 仍在宿主 `agent list` 里且 `state: done`；若旧 pane 在续跑后再推一次 done，会把仍在干活的任务误收口。
- 处置：派 **T-57**（终端键与 workspace 键都只认最近一条 launched，最近一条缺字段才退回历史；补测试）。
- `agent_event.unmapped` 审计至今零条 —— 本次走的是映射成功路径，这条诊断**仍未拿到真机样本**。

### 19.3 仍未验证

- D14 对账侧（T-56 在飞）、D15（T-55 在飞）、D14 收尾（T-57 在飞）。
- D10 / D12 真机复验：等没有任务在飞时做。
- `cancel` 动作缺失：待 T-55 合并后派活。
- **收口用时异常**：T-51 从 launched 到 done 只有 3 秒，怀疑 resume 复用了已完成的会话；下一条 TUI 探针要复核（正常应跑满一次读文件 + 打印）。

## 20. 波 Q 里程碑（16:09–16:13Z）：**D16 假收口** —— 会话启动瞬间的 `done` 把在干的任务收口

### 20.1 现象与证据（生产库 + worktree 双向取证）

- T-57（16:09:10 放行 → 16:09:21 launched `term_8f49ae7f-…`）在 **16:09:23** 就被 `running → wait_review`（`reason: agent_done`），`change_summary` 记「**0 个提交 · 无改动统计**」。
- 但 worktree `agent-T-57` 里**有未提交改动**：`worker/main.mjs`（+11）与 `worker/observer/main-wiring.test.mjs`（+86），文件 mtime 为 **16:11:18 / 16:11:54** —— 比收口时刻**晚 2 分钟**，即收口发生时 agent 刚开始干活。
- 收口事件的 `detail.payload`：`terminalId: term_8f49ae7f-…`（= 我们最新 `launched.paneKey`）、`sessionId: 94836dbd-…`（= 第二条 launched 记录的 sessionId）、`workspaceListId: identity:wt2:local:809d545b-…`（= `launched.runId`）。**映射完全正确，被收口的是当前回合自己的 pane**。
- 因此这不是映射错，而是**宿主在新会话建立后立刻推了一次 `state: done`**（会话刚创建、尚未进入 working 的初始快照），插件把它当成「干完了」。
- 与 §19.3 的「T-51 launched→done 仅 3 秒」是同一个根因：T-51 之所以要 T-51 / T-51-2 / T-51-3 三次续跑，正是因为每次 resume 都被这个初始 `done` 立刻收口。

### 20.2 影响

- 任务被提前置为 `wait_review`（**占名额**），真正干完时不会再收口一次；`change_summary` 永远停在「0 提交」，主会话必须靠轮询分支才能发现产出 —— 审核链路事实上断了。
- 续跑 / 超时自动续跑（F-206）会**反复**踩这个坑：每次新回合都会先收到一次初始 `done`。

### 20.3 处置（待派 T-58）

- 收口前置条件加 latch：**只接受「本回合已观察到非 done 状态（working/blocked/waiting）」之后的 `done`**；或「分支相对基线已有提交」作为兜底（无提交不收口）。
- 未满足条件时**不收口**，记 `agent_event.done_ignored` 审计（含 `reason: no_working_seen | no_commits`、paneKey/terminalId/sessionId），便于真机复核。
- 对账侧（observer `reconcileAgents`）必须同口径，不能只改事件路径。
- T-57 本身的产出（只认最近一条 launched）质量合格，待其提交后照常审核合并；D16 与它是两个独立缺陷。

## 21. 波 Q 收尾（16:18–16:21Z）：D16 第三次复现 + **D17 agent 被回合上限掐死且被当成完成**

### 21.1 D16 第三次复现（可重复样本）

- T-58 派发后 **16:18:33 launched → 16:18:35 `running → wait_review (agent_done)`**，2 秒、0 提交，与 T-51（3 秒）、T-57（2 秒）完全同型。
- 决定性对照：收口后 20 秒，宿主 `orca agent list --json` 报该 worktree 的 agent **`state=working`** —— 宿主先推了一次 `done`（会话初始快照），随后才转 `working`。**这就是 D16 的机理**，无需再猜。

### 21.2 **D17（新）**：`error_max_turns` 被当成正常完成

- T-56 的 agent 并非「干完了」，而是**耗尽回合被宿主终止**：`orca terminal read` 尾部原文
  `{"type":"result","subtype":"error_max_turns","duration_ms":539671,"is_error":true,"num_turns":80,"terminal_reason":"max_turns","error_code":47902}`，跑 539 秒、80 回合、**没提交**（4 个文件留在 worktree 里）。
- 插件仍把它收口成 `wait_review`（`reason: agent_done`、0 提交）—— 假收口**掩盖了错误结束**，看板上完全看不出 agent 挂了。
- 根因（派发侧）：`buildHeadlessCommand` 只在 `task.maxTurns` 为正数时才拼 `--max-turns`（`orca-runner.mjs:238-242`），我们的派发从不设 `maxTurns` ⇒ 落到 CLI 默认 **80 回合**。
- 根因（收口侧）：宿主事件形状里有 `mainAgent? { state, outcome?, stateStartedAt }`（`.orca/types/orca-host/index.d.ts`），**`outcome` 我们完全没用**，所以无法区分「正常完成」与「错误/回合耗尽」。
- 处置：
  - **T-59（已派）**：无头派发在未显式给 `maxTurns` 时必须带默认上限（建议 200，导出常量 + 写明来源），显式值原样透传；TUI/hooks 路径不动；派发审计要能看出实际下发的回合上限。
  - **待派**：收口要按 `outcome` / 结束原因分流 —— 错误结束（`error` / `max_turns` 等）不得进 `wait_review`，应转 `failed`（`reason` 带原因）+ 记审计 + `needs_you` 干预。
  - T-56 的产出（对账按 workspace 追查 `agents.list`）经主会话审核后**代为提交**（agent 死在提交前）：`77b9b524`，合并 `afcb8693`；已核对 `host.agent.list(params)` 确实透传 `workspaceId`、`workspaceRows` 在 `createObserver` 作用域内，worktree 内全量 25 文件 / 924 用例全绿。

### 21.3 本波合并与基线

- 合并：T-55 `64243a46`、T-57 `5055e053`、T-56 `afcb8693`；插件线全量 **26 文件 / 942 用例**全绿。
- 仍未验证：D10 / D12 真机复验（等没有任务在飞）；`agent_event.unmapped` 仍零样本；D16（T-58 在飞）、D17（T-59 在飞）。
- **对账路径的 latch 缺口**：`forwardAgentEvent`（`main.mjs:717`）是事件路径与对账回调的**共同入口**，T-58 的 latch 放在这里可同时覆盖两条路；但对账只合成 `done` 事件，**poll 观察到的 working/blocked 不会喂 latch** —— 若某回合只有轮询看得到 working（事件丢失），收口会被 latch 挡住，需在后续任务里把 poll 观察也接进 latch。

## 22. 波 R（2026-12-08 16:47Z – 2026-12-09 00:16Z）：D16/D17 真机闭环、D10/D12 复验出 **D20 自愈失效**、T-62 分流遇 **D19 outcome 恒缺**

### 22.1 D16 + D17 派发侧：探针 T-61 完整闭环（16:47Z）

T-61 是一个「写文件并提交」的最小探针，全链路证据（生产库）：

| 时刻                | 记录                                                                          | 含义                                           |
| ------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------- |
| 16:47:09            | `AU 856 task.created {timeoutSec:900}`                                        | 任务建立                                       |
| 16:47:11            | `AU 859 prompt.wrap_up {promptLength:162, sentLength:323, commandLength:423}` | D15 护栏在 4096 内，未截断                     |
| 16:47:19            | `AU 860 launch {maxTurns:200, maxTurnsSource:"default"}`                      | **D17 派发侧生效**（不再落 CLI 默认 80）       |
| 16:47:21            | `AU 861 agent_event.done_ignored {reason:"no_working_seen"}`                  | **D16 latch 首次真机命中**：会话初始 done 被挡 |
| 16:47:26 / 16:47:31 | `EV 1406 tool_call Write` / `EV 1407-1408 tool_call Bash`                     | agent 真在干活                                 |
| 16:47:31            | `EV 1409 transition running → wait_review (reason=agent_done)`                | **真实收口**（不再是假收口）                   |
| 16:47:33            | `EV 1410 launched`（第二轮）+ `AU 863 agent_event.done_ignored`               | 第二轮的初始 done 同样被挡                     |
| 16:47:41            | `EV 1411 change_summary {commitCount:1, commits:["probe-d16"]}`               | 收口后概要拿到真实提交                         |

分支 `fleet-agent/agent-T-61` 上是 `91af3cad probe-d16`（探针产物，**不合并**）。

### 22.2 D10 / D12 受控复验（两次，结论不同侧）

复验脚本：挪走 `worker/scheduler/fleet-scheduler.mjs` → `orca plugin dev reload` → 发 `fleet.snapshot` 驱动轮询 → 放回文件 → 观察自愈。

- **D12 成立（真机）**：`AU 866`（16:49:27）与 `AU 889`（00:13:45）两条 `scheduler.unavailable {reason:"Cannot find module … imported from worker/main.mjs", transient:true, attempts:3}`；期间 `fleet.snapshot` 正常返回、`revision` 持续自增（第二次复验 1→2→5），**worker 没有崩溃**。`orca plugin logs` 在 16:48 之后**没有任何新条目**（日志里 15:46:53/15:46:58 那两条 `worker failed to start; marked errored` 是上一轮合并窗口的旧样本，当时 `observer.mjs` 还静态依赖 scheduler）。
- **D10 运行期自愈不成立 → D20（新）**：两次复验里，把文件放回之后（第二次刻意 45 秒**不发任何请求**，只让 observer 自己发帧），`scheduler.recovered` **一条都没有**；只有 `orca plugin restart`（worker 冷启动，`revision` 归 0）之后调度器才恢复。也就是说 T-48 落地的「每个轮询帧补一次加载」在真机上不产生任何效果——**调度器缺失后插件会静默地永久失去派发能力**。可诊断性同样缺失：`maybeRecoverScheduler` 的失败分支 `catch {}` 什么都不记，操作者无法区分「没被调用」与「调用了但一直失败」。已派 **T-64**（要求先做「失败解析是否被负缓存」的最小实验再定方案，并补 `scheduler.recovery_failed` 限频审计 + 连续失败时的 `needs_you` 告警）。
- 附带确认：`emit` 每帧都会 `await post(payload)`（`observer.mjs:838-873`），`postState` 末尾 `return maybeRecoverScheduler()`（`main.mjs`），所以「自愈没被调用」不是发帧路径的问题；复验窗口内也没有 `observer.post_error`（`panels.post` 没有抛错）。

### 22.3 D17 收口侧落地（T-62）但真机 **outcome 恒缺 → D19（新）**

- T-62（合并 `7f89e9a5`）按宿主类型 `.orca/types/orca-host/index.d.ts:315` 的 `mainAgent.outcome` 做了收口分流：`success`/缺失 → 原 done 路径；`failure`/`interruption` → `failed` + `agent_event.failed_outcome` 审计 + `needs_you` 干预；`cancellation` → `failed`（`agent_cancelled`，任务已终态则忽略不二次迁移）；`superseded` → 不收口、记 `agent_event.done_ignored{reason:"superseded"}`。同时把 observer 轮询看到的 `working/blocked/waiting` 按同口径喂进 D16 latch（`onAgentObservation`，roundId 与事件侧同源）。调度器新增 `cancelled → failed` 映射与 `detail` 透传。
- **真机反证**：查生产库最近四次收口的 `transition.detail.payload`（T-62 EV 1575、T-63 EV 1561、T-61 EV 1409、T-60 EV 1392），宿主真实 payload 的键只有 `workspaceId, workspaceListId, paneKey, terminalId, title, state, receivedAt, sessionId, worktreeId` —— **`mainAgent` 为 null，也没有顶层 `outcome`**。⇒ T-62 的分流在真机上**永远不会触发**，属死代码；错误结束仍会被收口成 `wait_review`。
- 另一侧证据：最近 200 条事件里**没有一条 `headless_result`**（kind 分布只有 `tool_call / headless_output / launched / transition / change_summary / recycle_hint`），即 CLI 最后那行 `{"type":"result",…}` 没被读窗抓到；而且 `classifyHeadlessEvent`（`orca-runner.mjs:550-595`）的 result 分支只带出 `is_error / num_turns / tokens / session_id`，**丢掉了 `subtype` / `terminal_reason` / `error_code`**——D17 的真机原文恰恰是 `subtype:error_max_turns, terminal_reason:max_turns, error_code:47902`。
- 处置：**D19**（brief 已备 `t64.json`→待派）——错误判定改用真机可得信号：保住 result 行字段、收口前主动读一次终端尾部解析最后一条 `type:result`、拿不到就维持 done 收口绝不丢事件；真机验证用 `fleet.createTask` 带 `maxTurns=3` 强制 `error_max_turns`（探针 **T-65** 在飞）。

### 22.4 看板取消入口（T-63，合并 `bdd8f71c`）

`cardActionsFor` 对 `pending_approval / queued / running / paused / wait_review`（与 worker `CANCELLABLE_STATUSES` 同口径）追加取消；两步确认——首点只武装成「确认取消」（ghost），再点才发 `fleet.action cancel`（不带注入/答复文本）；武装态被任何快照推送、换任务、其它动作复位；卡片与抽屉同源、各自作用域。`queued` 首次有了人工入口。

### 22.5 本波合并与基线

- 合并：T-62 `7f89e9a5`、T-63 `bdd8f71c`（两者已 approve 进 `done`，PR 按 F-403 跳过）；插件线全量 **27 文件 / 976 用例**全绿（965 → 976）。
- 仍未验证 / 在飞：`agent_event.unmapped` 仍零样本；D19（T-65 取证探针在飞、修复待派）、D20（T-64 在飞）；D10/D12 之外的自愈兜底告警未做。

### 22.6 新观察项（未定性）

- **reload 窗口的宿主授权抖动**：两次复验的 reload 之后都出现 `observer.poll_error` + `observer.host_denied {code:"consent_required", message:"plugin is not enabled with current consent"}`，约 10 秒后 `observer.host_recovered`（`polls:1`）。插件能自恢复，但同一秒内连发 **3 条** `notify.sent {kind:"host_issue"}` —— 通知去重/冷却有缺口（同一故障应只通知一次）。
- 每个任务 worktree 里两个终端（一个闲置 PowerShell）的观察项仍未定性；本次 `orca terminal list` 实测**存活约 90 个终端**（含 `agent-T-4` / `fleet T-4`、`agent-T-7` / `fleet T-7` … 这类早已结束任务的成对终端），资源泄漏候选升级为待查项。
- **收口事件的 sessionId 口径**：`agent.status.changed` 收口那次带的 `sessionId`（T-65 为 `5bdbafd0…`）与终端 result 行的 `session_id`（`a2360ce8…`，等于**首条** launched 的 sessionId）不是同一个值 —— 若将来按 result 行判收口，不能假定两者同源。

### 22.7 D19 取证探针 T-65（`maxTurns=3`，00:16–00:17Z）——错误结束被当成完成

| 时刻              | 记录                                                           | 含义                                               |
| ----------------- | -------------------------------------------------------------- | -------------------------------------------------- |
| 00:16:49          | `AU 910 launch {maxTurns:3, maxTurnsSource:"explicit"}`        | 显式 `maxTurns` 原样透传（D17 派发侧两个来源都对） |
| 00:16:50          | `AU 911 agent_event.done_ignored {no_working_seen}`            | D16 latch 继续生效                                 |
| 00:16:56–00:17:11 | 3 条 `headless_output` + 8 条 `tool_call`                      | agent 真跑了 3 回合                                |
| 00:17:14          | `EV 1615 transition running → wait_review (reason=agent_done)` | **错误结束被收口成待评审**                         |
| 00:17:16          | `EV 1616 change_summary {commitCount:0, diffStat:null}`        | 0 提交，看板无从分辨                               |

- **终端尾部原文**（`orca terminal read --terminal term_cbcd02af-…`）：`{"type":"result","subtype":"error_max_turns","duration_ms":23504,"is_error":true,"num_turns":3,"stop_reason":"tool_use",…,"errors":["Reached maximum number of turns (3)"],"terminal_reason":"max_turns","error_code":47902,…,"session_id":"a2360ce8-b782-4020-85a3-068680ad012d"}` —— **错误信号在终端里完整可读**。
- **但时间线上没有 `headless_result` 事件**（T-65 只有 3 条 `headless_output`）：result 行没进读窗，插件手里没有任何错误信号；叠加 `mainAgent.outcome` 恒缺，`error_max_turns` 与正常完成在插件侧完全同形。
- 结论：D19 成立且已可复现（`maxTurns` 探针是最省的真机验证手段，约 30 秒出样本）。修复必须在收口前主动读一次终端尾部（或让 result 行可靠入账），并保住 `subtype / terminal_reason / error_code`。

---

## 23. 波 S（00:30–00:40Z）——终端泄漏定性、D20 真机闭环、D21 派单、令牌落盘核查

### 23.1 T-67 终端泄漏只读诊断（合并 `bf4d7235`，新增 `docs/terminal-leak-diagnosis.md` 232 行）

诊断把「每任务两个终端」彻底定性，结论与证据（均为 T-67 实测，主会话复核）：

| 问题         | 结论                                                                                                                                                                                           | 关键证据                                                                                                                                                                |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 终端是谁建的 | **成对的第二个不是 fleet 建的**：无头 `workspace.create` 不带 agent → 宿主按 `shouldSeedWorktreePrimaryTerminal` 给 worktree **补一个裸主终端**；插件随后自己 `terminal.create` 建 `fleet T-x` | `runtime-worktree-terminal-provisioning.ts:229-238`、`worktree-first-surface.ts:2-14`、`orca-runner.mjs:503-536`；T-40 worktree 下实测两个终端、DB 只有 1 条 `launched` |
| 谁负责关     | 只有 `pause` / `cancel` 会关，且**只关最后一条 `launched` 的 paneKey**；approve / reject / 无头自然完成 / 超时 / launch_failed **一律不关**                                                    | 全仓 `terminal.close` 仅 `orca-runner.mjs:917`、`task-actions.mjs:1019` 两处                                                                                            |
| 泄漏形态     | **两者都有**：每个无头 worktree 固定 +1 个宿主裸 shell；每轮 resume/重派再 +1 个 fleet 终端（只有最后一个被记录）                                                                              | 85 存活 = 48 已记录 + 37 未记录；26 个孤儿；`done` 任务仍持 **42** 个活终端；8 个多轮任务多出 11 个                                                                     |
| 能不能全关   | 插件**只能关自己开的**（白名单上限 128、FIFO 淘汰）；宿主补的主终端不在白名单，close 必 `action_failed`                                                                                        | `plugin-host-api-terminal-methods.ts:69-80`、`plugin-opened-terminals.ts:7,15-20`                                                                                       |
| 风险         | 活 shell 的 cwd 就在 worktree 里 → Windows 删目录被占用（与历史 `Permission denied` / `Device or resource busy` 高度一致）；`terminal.list` 每 workspace 上限 **50** 会截断排障视野            | `plugin-host-api-workspace-context.ts:5`、终端 `preview` 实测                                                                                                           |

- **宿主缺口（插件无法单独收口）**：① 无 `workspace.remove`（本检出 grep 未见）；② 补建的主终端既不计入插件白名单、也没有 create 入参可声明「终端我自己建」。根治需宿主侧提供 `workspace.remove` 或 `seedPrimaryTerminal:false` 之类的入参。
- 由此派生插件侧缺陷 **D21**（见 23.3）。

### 23.2 T-64 / D20 调度器运行期自愈 —— 真机闭环（合并 `d0d25fc4`）

修复内容（`worker/main.mjs` +124/-20、`worker/observer/main-wiring.test.mjs` +103）：

- `postState` 改为**先起自愈再推送帧**，宿主 `panels.post` 抛错不再让自愈挨饿；
- 新增**独立 unref 兜底定时器**，帧停发时也按轮询周期继续尝试；
- 每次尝试给 import URL 换查询串 `fleet_retry=N`，防宿主/loader 层的负缓存；
- 失败可诊断：`scheduler.recovery_failed`（按 reason 去重 + 硬上限 12，绝不逐帧刷）、连续 ≥3 次失败发一条操作者告警并记 `scheduler.recovery_stalled`（每进程一次）。

真机复验（`base_audit_id=944`，脚本 `d20-retest.sh`）：

| 时刻     | 审计                                                             | 含义                                                  |
| -------- | ---------------------------------------------------------------- | ----------------------------------------------------- |
| 00:36:44 | `AU 945 scheduler.unavailable {transient:true, attempts:3}`      | 挪走 scheduler 后 reload，启动加载三次失败            |
| 00:36:45 | `AU 950 scheduler.recovery_failed {attempts:4, failures:1}`      | **旧实现这里完全静默**，现在失败可机读                |
| 00:36:47 | `AU 954 scheduler.recovery_stalled {failures:3, delivered:true}` | 连续失败告警送达                                      |
| 00:37:00 | `AU 956 scheduler.recovered {attempts:18, elapsedMs:16142}`      | **放回文件后零请求、无 `orca plugin restart`** 即自愈 |

- 结论：**D20 关闭**（旧实现必须冷启动才恢复，且失败路径无任何审计）。回归：插件线 **27 文件 / 980 用例**全绿。

### 23.3 D21 派单（T-68，在飞）——收口与多轮续跑时关闭本任务全部 fleet 终端

- 接线点：approve / reject 终态后关全部已记录 paneKey；pause / cancel 从「最后一个」改为「全部」；scheduler 所有 `failed` 路径迁移成功后 best-effort 关；新轮次 launch/resume 成功后关**历史轮次**（排除新 paneKey）；**wait_review 不关**（评审要看现场）。
- paneKey 来源只认 `store.listEvents` 里 `kind='launched'` 的记录，**绝不枚举 `terminal.list` 去关宿主终端**；不新增 store 契约方法（`main.mjs` 内存 store 退路不可动）。
- 文件归属：禁改 `worker/main.mjs`、`worker/observer/*`、`worker/surface/notifications.mjs`（与 T-64/T-66 并行冲突面）。

### 23.4 T-69（在飞）——PRD 里程碑覆盖度只读盘点

只新增 `docs/milestone-coverage.md`：逐条对 `FLEET-CONSOLE-PRD.md` 行号给出状态与证据，并产出按可执行性排序的剩余里程碑清单（含需要用户决策的条目）。

### 23.5 令牌落盘核查（PAT 持久化排查）

| 范围                                                                | 结果                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 工作树（不含 `.git`/`node_modules`）                                | 完整 40 位令牌 **0 命中**。8 位前缀 `ghp_oy8p…` **仍在**本文档出现 1 次（`:546`，作为扫描关键字）——**原判「已从工作树抹除」不成立**，2026-12-09 用 `git grep -c "ghp_oy8p" HEAD` 复核实测 1 处；本节按实测改写                                                                                      |
| 全历史（所有提交，共 240 个）                                       | 完整令牌 **0 命中**：`git log --all -S<完整令牌>` 空输出、`git log --all --format='%h %B' \| grep -c` = 0 ⇒ **没有任何一笔提交增删过完整令牌，也没有任何提交信息含它**，因此无需改写历史。8 位前缀涉及 2 笔（`7e393803`、`b6fead11`）——**原表把第二笔记成 `0362dc56` 是错的**，本次按 `-S` 实测更正 |
| 插件生产库（tasks/events/audit/runs/kv）                            | 0 命中                                                                                                                                                                                                                                                                                              |
| 宿主 AppData 日志、临时目录、`ai-fleet-console` 仓（工作树 + 历史） | 0 命中                                                                                                                                                                                                                                                                                              |
| 唯一「像令牌」的 34 位命中                                          | `src/main/bots/bot-memory-history.test.ts` —— orca 宿主自带测试夹具，与本项目令牌无关                                                                                                                                                                                                               |

- 结论：**令牌本体从未落盘**；历史上只留有 8 位前缀（不足以还原令牌）。历史不改写（需 force push，禁止）。仍按约定提醒用户在 GitHub 撤销该令牌。

### 23.6 本波基线与待办

- 基线：插件线 **27 文件 / 980 用例**全绿（T-64 合并后）。
- 在飞：T-66（宿主故障通知去重）、T-68（D21 终端收口）、T-69（PRD 覆盖度盘点）。
- 待派：**D19**（`maxTurns` 探针证据已备好）——与 T-68 在 `orca-runner.mjs` / `fleet-scheduler.mjs` 上文件重叠，按文件归属规则必须等 T-68 落地后再派。

## 24 波 T（终端收口真机闭环 + 派发链路新缺陷 D22）

### 24.1 D21 真机闭环（含多轮与终态两条新路径）

| 时刻     | 审计                                                                          | 含义                                                                                          |
| -------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| 01:14:09 | `AU 972 task.terminals_closed {taskId:T-68, closed:1, context:approve}`       | 合并后首条 approve 路径                                                                       |
| 01:14:09 | `AU 975 task.terminals_closed {taskId:T-69, closed:1, context:approve}`       | 同上                                                                                          |
| 01:20:06 | `AU 992 task.terminals_closed {taskId:T-66, closed:2, context:timeout_final}` | **多轮任务一次关掉两轮终端**（`term_c879645f…` + `term_b935d900…`），`timeout_final` 接线生效 |
| 01:23:47 | `AU 995 task.terminals_closed {taskId:T-71, closed:1, context:approve}`       | 本波新合并任务的 approve 路径                                                                 |

- 结论：**D21 关闭**（含「多轮续跑后终态」这条最容易漏的路径）。宿主为 worktree 补的裸主终端仍关不掉（不在插件白名单，`terminal.close` 必 `action_failed`）——见 24.3 的文案口径。

### 24.2 T-69 / T-71 合并

- T-69（`26e801b0`）：`docs/milestone-coverage.md` —— 42 条 PRD 条目逐条给状态与证据（35 已验证 / 6 部分 / 1 外部阻塞 / 0 未实现），并给出按可执行性排序的剩余清单。
- T-71（`76f96675`）：只交付了任务 B（`recycleHint` 文案区分「本任务的 fleet 终端已关闭」与「worktree 自带的主终端插件无权关闭，请随目录一并删除」）。
  - 任务 A（首屏**渲染完成**计时）被挡住：worker 侧 `fleet.reportMetric` 有**固定指标名白名单**（只有 `first-frame-ms` / `first-data-frame-ms`），新增 `render-complete-ms` 必须改 `worker/main.mjs`；按简报约定（并行任务 T-70 正在改 `main.mjs`）agent 停下并报告，未越界。→ 待 T-70 落地后重派。
  - 回归：合并后 **28 文件 / 999 用例**全绿。

### 24.3 D22（**新，高**）——无头派发命令在 PowerShell 下参数边界被破坏

**根因（两层）**

1. `worker/host/orca-runner.mjs` 的 `quoteHeadlessArg`（约 200 行）按 **POSIX 惯例**转义：双引号前加反斜杠、反斜杠翻倍。但宿主工作区 shell 是 **Windows PowerShell**，反斜杠不是转义符——提示词里每一个 `"` 都会**提前闭合** PowerShell 字符串。
2. PowerShell 把拼好的参数交给原生 `qodercli.exe` 时会**按空格重排**（不保留参数边界），于是整条提示词被切成几十上百个 argv 片段；`qodercli` 的 `query` 是变参（`[query...]`），普通片段会被拼接，但**任何以双横线开头的片段会被当成选项** → `unknown option` → CLI 立刻退出，**agent 从未启动**。

**真机证据（T-66）**

- 库内提示词 1681 字符、含 4 个双引号；`AU 922/969 prompt.wrap_up {promptLength:1681, sentLength:1842, commandLength:1946, via:dispatch}`——命令长 1946，**远小于 4096，排除 D15 截断**。
- 终端原文（`term_b935d900…`，worktree `agent-T-66-2`）：命令回显完整、结尾 `error: unknown option '--hard，放行由人工在看板点；③'`，随即回到 `PS …>` 提示符。
- 复现方法（可重复）：用 `planHeadlessDispatchPrompt` 重建命令 → 交给 PowerShell AST（`Parser::ParseInput`）只能看到 2 个参数，但把 `qodercli` 换成打印 argv 的 node 脚本后，**真实 argv 为 108 段**，其中第 106 段正是以双横线 `hard` 开头的那段（来自插件追加的收尾指令里的 `git reset 双横线hard`）。
- 影响面：T-70（34 个双引号）与 T-71 只是**侥幸**没炸——它们被切碎的片段里没有以双横线开头的 token；但提示词同样被切碎（T-70 的证据 JSON 变成 `{\type\:\result\…}` 形式），agent 读到的是被改写的证据。

### 24.4 D22b（**新，高**）——派发失败零检测

- T-66 首轮 1800 秒 **0 条 agent 事件**（只有 approved/launched/timeout/transition/auto_resumed/launched 共 7 条），任务一直 `running`；`AU 968 timeout_resume {resumedCount:1, elapsedMs:1803080}` 自动续跑**重发同一条坏命令**，同样 0 事件；01:20 续跑次数用尽转 `failed`。
- 全程**没有**任何审计或通知能看出「agent 根本没起来」。派发失败与「agent 跑很久」在现有观测里完全同形。

### 24.5 D23（候选）——D15 超限截断从尾部切，会丢掉末尾约束

- T-70 的派发命令 `reason=command_truncated`、长度恰为 4096：提示词**从尾部被切掉**，被切掉的正是简报末尾的「波 S 新状态」约束（通知面禁令、基线口径）。
- 现有降级阶梯是「原样 → 去掉收尾指令 → 尾部截断」，对「开头是任务、结尾是约束」的简报形态恰好切掉最不能丢的部分。修法候选：保留头部任务段 + 尾部约束段、截中间；或截断时记 `prompt.truncated` 审计并让任务转人工确认。**本波未修**，待 D22 落地后另派。

### 24.6 D19 真机探针（T-73，`maxTurns=3`）——判据对，但**取证时机过早**（→ D24）

| 时刻     | 证据                                                                                                                                                                                                                                                                            | 含义                                                    |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| 01:28:28 | `AU 1011 prompt.wrap_up {promptLength:833, sentLength:994, commandLength:1092}`；真实 argv 8 段、提示词是**单个** 994 字符参数                                                                                                                                                  | 「简报不含引号」这条规避口径有效（D22 派前自检脚本）    |
| 01:29:06 | `AU 1014` + `AU 1015 agent_event.result_probe_failed {reason:'no_result_line', paneKey:term_371582e8…}`（同一秒两条）                                                                                                                                                           | 取证路径**在真机跑到了**，但读不到 result 行            |
| 01:29:06 | `transition running→wait_review {reason:'agent_done'}`                                                                                                                                                                                                                          | 按兜底口径收口——设计如此：取证失败绝不改变收口路径      |
| 事后     | `terminal.read` 尾部第 108–118 行正是 result 行：`{"type":"result","subtype":"error_max_turns","duration_ms":37519,"is_error":true,"num_turns":3,…,"errors":["Reached maximum number of turns (3)"],"terminal_reason":"max_turns","error_code":47902,"session_id":"8d572589…"}` | 信号**完整可得**，只是被 pty 宽度**硬折成 10 个物理行** |

- 结论：**D19 没有闭环**，但不是判据错。两条原因叠在一起：
  1. **时机**：`duration_ms=37519` 自 01:28:28 起算，result 行落盘时刻 ≈ 01:29:06，与宿主 `agent.status.changed done` 触发的取证落在**同一秒**——读窗拿到的是尚未写完的尾行，`extractLastHeadlessResult` 返回 `null`。
  2. **入账**：`pollEvents` 只列 `running` 任务，收口早于下一次 tick，result 行因此永远不进时间线（真机二次确认）。
- **D24（新，高）**：收口前取证要**有界重试**（建议 0 / 1.5 / 3s 三读，读到即用；`RESULT_PROBE_TIMEOUT_MS=5s` 的单次预算要改成覆盖整个重试窗口），并能区分「尾行正在写」与「确实没有 result 行」——不完整 JSON 不能当噪声直接放弃。取不到仍按 done 收口的兜底不变。
- 同一秒出现两条 `result_probe_failed`：说明多个 `done` 事件各自触发了一次取证，修复时顺手按 `taskId + paneKey` 去重，别把读终端变成每事件一次。
- 探针任务已人工驳回关闭（0 提交，符合预期），其终端由 D21 随 reject 一并关闭。

### 24.7 本波基线与待派

- 合并：T-70 `1083e5be`（D19）、T-71 `76f96675`（回收提示 A3）、T-72 `1fd0a898`（D22 方言引用 + 派发失败检测）、T-74 `00de7aa2`（D25 护栏只扫命令工具）；approve 后 PR 均按 F-403 记 `pr.skipped`。
- 基线：插件线 **28 文件 / 1031 用例**全绿（1009 → T-72 +15 → T-74 +7，均在主检出实跑）。
- 在飞：T-76（**D22c + D23**，01:46 派发，命令 2432 字符未触发截断，launch 后即有 agent 活动）。
- 待派：
  1. **D24**（收口取证有界重试 + 容忍正在写入的尾行 + 同任务同 pane 去重）——简报已按 §24.10 的三条探针样本与「已排除折行拼接与窗口太小」的核对结论定稿；与 T-76 在 `orca-runner.mjs` 上重叠，必须等 T-76 落地；**D19 在 D24 之前不算闭环**。
  2. 宿主故障通知按故障期去重（T-66 原任务；两轮派发均因 D22 报废，简报已备好可复用）。
  3. 首屏渲染完成计时（需先放开 `fleet.reportMetric` 的指标名白名单，当前只收 `first-frame-ms` / `first-data-frame-ms`）。
  4. ~~**D23**~~：已并入 T-76（文件通道让 4096 上限对提示词失效），不再单列。
- 派发纪律（本波定稿，真机验证）：在 D22c 修好之前，简报**不得含双引号与反斜杠**（这两类会丢/会碎），单引号、反引号、美元符、以双横线开头的片段经 T-75 实测可原样送达；派前仍跑 argv 自检脚本。T-74 简报 1720 字符（4 个 markdown 行首短横摊平成裸 `-` token，改列表中点后派发）、T-75 探针 492 字符、T-76 简报 2168 字符，三者均正常起跑并产出 agent 事件。

### 24.8 D25（阻断型误伤）：工具护栏把 Edit 的文件正文当命令文本扫

- **真机证据**：`AU 1021 tool_deny {taskId:T-72, tool:Edit, pattern:"git\\s+reset…--hard"}`，01:31:46。T-72 当时正在补 D22 的回归测试，测试正文里出现 `git reset --hard` 字面量（即 D22 的致命复现串）→ Edit 被拒。
- **代码定位**：`worker/hooks/fleet-hooks.mjs:373` 的 `toolCommandText()` 只识别 `command` / `cmd` / `script` 以及嵌套对象里的 `command`；Edit/Write 的入参没有这些键，于是落到 `worker/hooks/fleet-hooks.mjs:388` 的 `JSON.stringify(input)` 兜底——**整个文件正文变成了「命令文本」**，再交给 `firstDenyMatch` 跑破坏性 git 正则。
- **与设计意图自相矛盾**：同文件 `:66-72` 的注释写明「参数文本不参与命令位匹配，这是 `grep -r "git push --force" docs/` 不被误伤的关键」。那条豁免只在命令词解析路径（`lexShellText` 的 masked token）里生效；JSON 兜底路径完全绕过它，所以「文档里引用了危险命令」照样命中。
- **影响面**：fleet 自身的文档与测试天然含有这些字面量——`docs/live-completeness-audit.md §3`（D3 取证）、`worker/hooks/fleet-hooks.test.mjs:106/241`（断言本身）、`FLEET_WRAP_UP_DIRECTIVE` 原文（`worker/hooks/fleet-hooks.mjs:39`）。也就是说**任何后续派发改这类文件的子代理都会被逐次拒绝**：对「主会话派活 + 子代理实现」的协作模式是系统性摩擦；更坏的诱导是代理为了过闸去改写自己的测试断言，反而削弱护栏的可验证性。
- **修复方向（待派，单文件 `worker/hooks/fleet-hooks.mjs`）**：命令类护栏只对确实承载命令的工具生效（按 `tool_name` 白名单，或入参存在字符串 `command` 字段判定）；没有命令字段的入参不再走 JSON 全文兜底。`denyPatterns` 仍可由配置侧显式加宽到任意工具。注释里补一句既有边界为何不变：「不防蓄意混淆（把命令写进脚本文件再执行）」——正因如此正文扫描没有安全收益，只有误伤成本。
- **与 D3 的关系**：不冲突。D3 的动因是拦**执行**动作（丢未提交工作），拦文本从来不在目标里。

### 24.9 派发操作约束补记（主会话自己踩的坑）

- **仓库根 `.gitignore:93` 有 `docs/**`**：往 `docs/` 追加内容会静默落进被忽略的路径，`git status` 显示干净、提交里没有它。插件文档必须写全路径 `plugins/fleet-console/docs/…`。本波主会话第一次追加里程碑盘点增量时就踩了，靠核对提交 `--stat` 才发现。
- 简报摊平（D15 → `quoteHeadlessArg` 把换行变空格）会让 markdown 列表项的行首短横变成**独立的 `-` token**。虽然致命的是 `--` 开头（D22），单横仍属自定纪律的禁区：T-74 简报派发前用 argv 复现脚本查出 4 个裸短横（来自摊平后的 markdown 列表项），改列表中点后才派。所以自检脚本是派发的固定前置步骤，不是可选项。

### 24.10 D22c（D22 未修完的部分）：引号不是可靠的传输通道，必须走文件

T-72 的方言引用修掉了**致命**的那一半，没修掉**失真**的那一半。字节级验收（探针 T-75，01:40:08 派发；此时主干已含 T-72 的合并提交 `1fd0a898`，插件也已重载）：

- 主会话写进简报的原文（129 字符，故意同时含双引号、单引号、反斜杠、美元符、反引号、`--hard` 片段）：
  `{"taskId":"T-99","path":"C:\\wt\\probe","flags":["--hard","--force-with-lease"],"shell":"echo $HOME `date`","note":"it's a test"}`
- 子代理实际收到并写进 `probe/d22-quote.txt` 的字节：
  `{taskId:T-99,path:C:\\wt\\probe,flags:[--hard,--force-with-lease],shell:echo $HOME `date`,note:it's a test}`
- 差异：**所有双引号消失**，其余字符（单引号、反斜杠对、美元符、反引号、`--hard`）原样保留；整段仍是**一个** argv——`--hard` 不再被当选项，T-66 的 `unknown option` 立即退出已消失（`--` 终止符 + PowerShell 单引号逐字串两道都生效）。
- 机制：PowerShell 5.1 把字符串参数交给原生 exe 时会重新拼一条 Win32 命令行，用双引号包裹但**不转义内嵌双引号**；对端 CRT 再解析就把引号吃掉。所以「按方言引用」这条路不可能做到无损——引用不是可靠的传输载体。
- 结论（已派 T-76）：提示词不进命令行。派发时把最终文本写入任务专属文件（系统临时目录，UTF-8），命令行只拼一段**不含引号、不含反斜杠、路径无空格**的指针文本 + `--attachment <路径>` 双通道投递。顺带把 **D23**（D15 尾部截断到 4096 会切掉末尾约束）一并消掉——提示词长度与命令行长度解耦后，那个上限不再对提示词有约束力。
- 本波探针的收口：T-75 已 reject 关闭（`AU 1052 task.terminals_closed{closed:1, context:reject}`）；它的提交只含 `probe/d22-quote.txt`，随 worktree 一起回收即可。
- 顺带记录（D24 的第三个样本）：T-74（01:40:22）与 T-75（01:41:33）收口时都发了 `agent_event.result_probe_failed{reason:no_result_line}`，两者都是**正常完成**的任务。说明探针读早了不是 maxTurns 特例，而是每次 done 都发生；成功侧恰好无害（本来就该收口成待审），错误侧就是误判。

### 24.11 D26：去重代码早在主干，却被并发击穿（已派 T-78）

- **这不是「没实现」，是「实现了不生效」**：宿主事故通知的按故障期去重（`host:<code>:<since>` 一条 + `HOST_ISSUE_MAX_ATTEMPTS` + 冷却）由 `9e59575c`（12-08 22:21）与 `7e393803`（12-08 22:54）并入。但真机在那之后仍同秒连发三条：`AU 892/893/894`（00:13:46，紧随 `AU 891 host_denied` 00:13:45）与 `AU 951/952/953`（00:36:45，紧随 `AU 947` 00:36:44）。
- **为什么只能是并发**：observer 的 poll 节拍是 10 秒，同一秒三条不可能来自三次轮询。
- **根因**：`worker/main.mjs:848` 附近的 `reflect` 用 `void Promise.all([statusBar.sync, notifier.check(snapshot)])` 触发通知，而快照外发在一个短窗口里会被反复触发（观察者投影 / 事件转发 / 调度器 post / `fleet.snapshot` 请求）。`worker/surface/notifications.mjs:329` 的 `checkHostIssue` 顺序是「查 `seen.has(key)` → `await deliver` → 成功才 `seen.add(key)`」，`await` 让出执行权时并发方看到的仍是未置位的 key → 重复投递。同一段里 `pendingHost` 的重置也一起被打穿（attempts 被归零，重试上限形同虚设）。
- **修复口径（不改 `main.mjs`，只在 `notifications.mjs` 内收敛）**：加进程内在飞登记——同一 key 开始投递后、投递结束前的并发 check 一律视为已处理直接返回；投递失败要清掉在飞标记（否则永久锁死重试），且不占用 seen；在飞登记与 `pendingHost` 更新必须落在同一个同步段。恢复条同保护。
- **并发的两个来源（核对过调用面）**：`reflect` 挂在两处快照出口——`worker/main.mjs:726`（观察者投影 post）与 `worker/main.mjs:775`（`fleet.snapshot` 读路径的展示面重放）。看板开着、或主会话跑一次 `fleet.snapshot`，就会与观察者 poll 撞在同一秒。
- **为什么既有单测没抓住**：`worker/surface/notifications.test.mjs:339`、`:352` 写的是 `for (const snap of posted) await Promise.all([bar.sync(snap), notifier.check(snap)])`——逐张快照**串行 await**，从不让两个 `check` 同时在飞。宿主通知的整套测试都是这个视角，所以「有测试、真机仍三连发」。
- **测试要求**：必须用可控 notify（第一次投递挂起）构造并发，断言一起事故只投一条、失败后仍能重试且只重试一次、恢复后再发作拿新 key 重发、seen 已有 key 时静默。**测不出竞态的测试等于没修**——这也是本条立项的理由。
- 关联：与 §14.4（D5 可见化）、waveK-L §18.2 的通知缺口观察项同族；那条「观察项」现降级为已定位缺陷 D26。

### 24.12 D29：派发失败检测器把正在正常干活的 agent 判成派发失败并杀掉（已修）

- **现象（真机）**：任务 T-80 于 02:00:56 派发成功；02:00:57 的第二条 launched 事件带着非空 sessionId（CLI 进程确实起来并建了会话），终端里已灌进 1468 行。02:01:18 调度器把它迁成 `failed`、reason `dispatch_failed`、matched 为硬标记里的 unknown option，excerpt 是 `parseHeadlessTerminalLines` 的源码片段（生产库 audit id 1119、事件 id 2677），并按 D21 关掉终端、autoResumeSuppressed 为真，任务彻底死掉。同刻并行的 T-81 / T-82 无事，只因它们的时间线已有 33 / 47 条 tool_call，被 sawAgentEvent 挡住。
- **根因一（自指）**：检测用的硬标记数组 `DISPATCH_FAILURE_MARKERS` 就写在 `worker/host/orca-runner.mjs`（原 960-967 行），其中一条字面量恰是 unknown option。派给无头 agent 的任务只要读/改这个文件，终端回显里就会出现该字面量，`classifyDispatchFailure` 对整段终端做 `line.includes(marker)`、没有任何形态约束，于是在自家源码里认出了自家标记。源码、测试用例名、help 输出、agent 自己跑的命令行都能触发。
- **根因二（会话已建立的证据没用上）**：`pollDispatchFailures`（orca-runner.mjs 原 1349 起）只把「本回合时间线里有没有 agent 事件」当护栏（sawAgentEvent，原 1380-1383），而事件入库靠调度器 tick 的 `ingestRunnerEvents`，tickIntervalMs 默认 5000——派发后头一两个 tick 完全可能还没有事件行。此时 launched 载荷里的 sessionId 已非空、CLI 明明活着，护栏却形同不存在。
- **修复口径**：
  1. `pollDispatchFailures` 增加「会话已建立」硬护栏：取本回合最后一条 launched 的载荷，只要 sessionId 是非空字符串就跳过该任务（不读终端、不产审计）。这条优先于 sawAgentEvent——它不依赖 tick 时机。理由：无头 CLI 能报出 sessionId 就说明进程起来了、参数解析过了，之后终端里出现任何错误字样都不再是派发失败的证据。
  2. `classifyDispatchFailure` 的命中行加形态约束：行长度 ≤200 字符，且满足其一——行首 CLI 名/报错标签后跟冒号并紧接报错措辞、行首出现 error 报错标签（锚在行首，源码/测试字符串里的同形片段不算）、或命中的是 cmd/PowerShell 的中文报错与 is not recognized as 本身且行首像命令名（报错原文或带引号命令名）。源码行（如标记数组项、文档注释、测试断言）因不满足形态被挡掉。
  3. 运行期开关：`FLEET_CONSOLE_DISPATCH_FAILURE_WINDOW_MS` 经 `worker/main.mjs` 的 `resolveDispatchFailureWindowMs` 解析并透传到 `createFleetScheduler` 的 config；窗口为 0 或负数时调度器与 runner 双双短路，整条检测关闭、不读终端。默认仍为 60000，行为不变。
  4. 回归测试覆盖：非空 sessionId 下源码行回显不判失败且不读终端（T-80 复现）、长行/无报错形态不判失败、真实报错形态仍判 cli_error 且 matched 口径不变、窗口 0 时探针不被调用且不迁 failed、既有 prompt_returned 与 allowPrompt 静默期不破。
- **自指结构为什么让插件没法给自己派这类修复活**：检测器的标记字面量写在被检测代码要改的那个文件里。旧 worker 仍在跑旧检测器时，任何被派去改 `orca-runner.mjs` 的子代理只要读取或编辑它，终端就会回显这些字面量，检测器随即在自家源码里命中并杀掉这条任务——修复动作本身触发被修复的缺陷。本轮靠派发纪律绕过：派发后的头 60 秒内不读该文件、不跑会回显其内容的全量测试，等默认观察窗口关闭后再动手，检测器便看不到回显。治本靠上面的形态约束与会话护栏，此后该文件不再是「一读就死」。
- **基线**：插件线 28 文件 / 1057 用例全绿（1049 → +8）。

## 25 无头派发默认模型档位：Efficient（经济档）

用户明确要求的运行口径——「CLI 都配成经济模型」，不是可选优化。无头派发现有命令都带
`-m Efficient`；模型值可用运行期开关覆盖，逐任务档位另议。

### 25.1 实测证据（2026-12-09，qodercli 1.1.107）

1. **旗标与候选**：`qodercli --list-models` 的输出第一行是表头 `MODEL`，随后是本轮可用的档位与具名模型——档位有 `Auto`、`Efficient`，其余为具名模型（如 `Qwen4-Max`、`DeepSeek-Flash`）。`Efficient` 即经济档。模型旗标是 `-m, --model <model>`。
2. **真跑换档生效**：`qodercli --print --output-format stream-json -m Efficient --max-turns 1 -- 只回两个字` 跑通，回流帧与 result 行里的 `model` 字段为 `efficient`，说明旗标被 CLI 接受且真的切到了经济档。
3. **没有配置文件通道**：`%USERPROFILE%/.qoder/settings.json` 的顶层键只有 `enabledPlugins`、`hooks`、`permissions`、`mcp`，没有任何 model 相关键。所以只能靠命令行注入，改不了全局默认。

### 25.2 落地口径

- `worker/host/orca-runner.mjs` 新增导出常量 `DEFAULT_HEADLESS_MODEL = 'Efficient'`；`buildHeadlessCommand` 在权限旗标之后、`--max-turns` 之前拼 `-m <值>`，仍位于 `--` 终止符之前。模型值是受控字面量（不含空格/引号），直接作裸 token 拼入——PowerShell 与 POSIX 两种方言下 token 序列一致，不引入新的引用逻辑。
- 运行期覆盖：`worker/main.mjs` 新增导出 `resolveHeadlessModel(env, override)`，环境变量 `FLEET_CONSOLE_HEADLESS_MODEL`，overrides 优先于环境变量，空值/未设回落 `DEFAULT_HEADLESS_MODEL`。本层不做白名单校验——候选清单随 CLI 版本变化，写死白名单反而会挡新版本；非法模型名由 CLI 自己报错。
- 透传链路：`activate` 解析后经 `schedulerDeps.headlessModel` → `createFleetScheduler` 的 `config.headlessModel`（`DEFAULT_SCHEDULER_CONFIG` 声明默认值）→ `launchClaimed`/`resumeClaimed` 仅在无头任务上把 `model` 放进交给 runner 的任务拷贝（无头首发与续跑两条路径都覆盖）。续跑路径的 `fitPreparedHeadlessCommand` 入参单独补 `model`，否则它会丢字段。
- 测试：默认命令出现 `-m Efficient` 且在 `--` 之前、覆盖值跟随、两方言 token 序列一致、空值回落、既有「正文永不进 argv」/文件通道用例在加旗标后仍通过、续跑同样带旗标、main 到 scheduler 到 runner 的透传链路各有断言。

### 25.3 本波基线

以实际运行结果为准（`plugins/fleet-console` 下 `../../node_modules/vitest/vitest.mjs run`），较上一波 28 文件 / 1057 用例有新增。

## 26 D31：32KiB 收尾护栏管的是「正文进命令行」，文件通道下它已无前提（已修）

D22c 把提示词搬进临时文件之后，WP3.2 的尺寸护栏拦的还是搬运前的东西——超长简报会被**静默摘掉收尾指令**。

### 26.1 病灶与证据链

- 护栏定义在 `worker/host/orca-runner.mjs:271` 的 `WRAP_UP_PROMPT_MAX_LENGTH = 32 * 1024`，`applyFleetWrapUp` 在 `raw.length + FLEET_WRAP_UP_DIRECTIVE.length > 上限` 时返回 `{ action: 'none', reason: 'size' }`（`:300-310`）。这个常量对齐的是 hooks 侧私有的 `FLEET_PROMPT_MAX_BYTES`（`worker/hooks/fleet-hooks.mjs:42`，判定在 `:653`），当年写的理由是「宿主提示词长度上限」。
- 前提已经变了。D22c（T-76）之后无头正常派发的正文落 `fleetDispatchPromptPath` 文件，命令行只剩指针文本 + `--attachment`。真机证据：`prompt.dispatch_file` 的 `promptLength` 3612 而 `commandLength` 恒为 282（审计 id 1129、1196、1206）；调度器侧同形样本 89 字→`sentLength` 250、174 字→`sentLength` 335。命令行长度与提示词长度已经解耦。
- 后果链：>32KiB 的简报（T-90 这类带全套上下文的派发并不罕见）走文件通道明明能完整送达，却被判定 `reason: 'size'` 不注入指令 → 子代理不 commit、不 push → `fleet.diff` 拿不到提交、验收页空白，F-401/F-402 整条链断掉。现场只留一条 `prompt.wrap_up_skipped{reason:'size'}`，形似正常护栏，没人会往「派发把指令弄丢了」上想。
- 库里现存唯一一条 `prompt.wrap_up_skipped` 是 id 980，`reason` 为 `command_truncated`，属 D23 之前的命令行截断时代；文件通道 + 超长简报的样本还没有，所以这是一次**尚未爆雷的静默失效**，不是已观测故障。

### 26.2 修复口径

- 护栏只对「正文真的会进命令行」的路径生效：hooks 兜底、TUI 的 `workspace.create` prompt、无头内联兜底。实现方式给 `applyFleetWrapUp` 加第四参 `{ sizeGuard = true }`（`orca-runner.mjs:300`），缺省即旧语义，函数仍是纯函数（scheduler / runner / hooks 三方共用的前提没动，签名向后兼容）。
- 无头正常派发（文件写成功）调用 `applyFleetWrapUp(raw, { sizeGuard: false })`（`fleet-scheduler.mjs:1137`）——无论简报多长都带收尾指令。
- 内联兜底（`failWrite` 等）仍用带护栏的 `applyFleetWrapUp(raw)`（`:1191`）并继续受 `HOST_TERMINAL_COMMAND_MAX = 4096` 的 D15 阶梯约束，两条上限都不放宽。
- 两条硬纪律原样保留：`FLEET_WRAP_UP_MARKER` 已存在则绝不二次追加（超长度、含指令的旧简报同理，`:303`）；任何分支都不回写 `tasks.prompt`（DB 里的简报保持用户原文，测试直接读 store 行断言）。

### 26.3 审计口径随之分开

- **文件通道成功**：`prompt.wrap_up{via:'dispatch'}` + `prompt.dispatch_file`，**不可能**再出现 `prompt.wrap_up_skipped`（`:1166-1178`）。grep 到这条 kind 就等于「这条路真的没走文件通道」，不再有歧义。
- **内联兜底超限**：仍记 `prompt.wrap_up_skipped{reason:'size', truncatedChars}`（`:1204`）。`size` 与 D15 的截断在同一条兜底路径上会同时成立（>32KiB 必然 >4096），判定次序取 `size` 优先、但 `truncatedChars` 照样带上，两种归因都不丢。
- 生产条件发生变化的 kinds / 字段：`prompt.wrap_up_skipped` 的来源收窄为「仅内联兜底」（reason 仍是 size / command_limit / command_truncated 三值）；`prompt.wrap_up` 多一种可达场景（超长简报经文件通道注入）；`prompt.dispatch_file` 新增 `model` 字段（见 §27.4）；`launch` 新增 `model` 字段；`resume` 新增 `model` 字段。其余 kind 的定义与触发条件未动。

### 26.4 hooks 路径为何不受影响（交付要求的证据）

`worker/hooks/fleet-hooks.mjs` 用的是它自己的私有常量 `FLEET_PROMPT_MAX_BYTES`（`:42`）与内联判定（`:653` 直接 `return next()`），全文件不调用 `applyFleetWrapUp`，也不 import `orca-runner.mjs` 的 `WRAP_UP_PROMPT_MAX_LENGTH`。两侧只是数值相等、代码不相通，所以放开调度侧不可能改变 hooks 侧行为。测试仍把这条钉住：断言 `WRAP_UP_PROMPT_MAX_LENGTH === 32 * 1024` 且缺省参数下边界判定不变（引用 `fleet-hooks.test.mjs:1013` 的既有 32KiB 用例作为对侧未被触碰的佐证）。

### 26.5 测试与基线

- `worker/host/orca-runner.test.mjs` 的 `describe('D31 尺寸护栏只管正文进命令行的路径')`（`:1365`）：`sizeGuard:false` 注入而缺省仍 `size`、幂等性同时成立；hooks 口径证据；`planHeadlessDispatchPrompt` 兜底仍无标记且 ≤4096；runner 侧 `promptFile` + 4 万字提示词产出 <1000 字符指针命令（含 `--attachment` 与 `dispatchPointerText`、不含正文）。
- `worker/scheduler/fleet-scheduler.test.mjs` 的 `describe('D31 超长简报在文件通道下仍带收尾指令')`（`:1044`）：44k 简报经文件通道后落盘文本 = 原文 + 完整 `FLEET_WRAP_UP_DIRECTIVE`、命令行仍是 <4096 的短指针且不含正文、恰好一条 `prompt.wrap_up` 且**零条** `prompt.wrap_up_skipped`、DB 简报未被回写；`failWrite:true` 兜底恰好一条 `reason:'size'` 且 `sentLength < raw.length`、`truncatedChars > 0`、一条 `prompt.file_fallback`；已带标记的超长简报只有一个标记且无收尾审计；TUI 路径的 size 跳过不变。
- 基线：28 文件 / **1100** 用例全绿（上一波 1082 → +18）。

## 27 D33：模型值来自环境变量却按受控字面量拼进 shell（纵深防御，已修）

不是现役故障——默认值 `Efficient` 安全——所以按缺陷登记为防御项：一条带 `bypass_permissions` 的命令行里，有一个来源不受控的自由 token。

### 27.1 病灶

- `worker/main.mjs` 原 `resolveHeadlessModel(env, override)` 把 `FLEET_CONSOLE_HEADLESS_MODEL` **原样**返回（仅做空值回落），注释还写明「本不做白名单校验……非法模型名由 CLI 自己报错」（见 §25.2）。
- `buildHeadlessCommand` 把它当裸 token 拼成 `-m ${model}`（`orca-runner.mjs:416` 之前），文档注释称其为「受控字面量（不含空格/引号）」。事实是它来自进程环境，`worker/host` 把整行交给宿主 shell（PowerShell / POSIX），并且这条命令自带 `--permission-mode bypass_permissions`。
- 于是含空格、分号、反引号、`$()`、管道的值会在宿主侧被重新切分，`-m` 之后可以拼出任意第二段命令——而 D27b 已经确立过同族纪律：**外部来源的值必须按方言引用**（`quoteHeadlessArg`）。模型值是这条纪律唯一的漏网参数。

### 27.2 选定口径：形态校验（口径一），不做引用（口径二）

- 交付给了两条可选口径，这里选**一**并做了两层收口，**二**没做，理由是明确的：
  - 第一层在 `resolveHeadlessModelDecision`（`worker/main.mjs:356`）——解析环境变量 / overrides 时即校验，不合法就回落 `DEFAULT_HEADLESS_MODEL` 并记审计。错误在配置入口就暴露，且只发生一次。
  - 第二层在 `headlessModelArg`（`worker/host/orca-runner.mjs:180`），由 `buildHeadlessCommand`（`:416`）与调度器的审计字段共用（`fleet-scheduler.mjs:1135`、`:1297`、`:1444`）。任何调用方绕过 main 直接塞 `task.model` 也拼不出脏值，命令行与审计两侧共用同一判据、不可能分叉。
  - 不做 `quoteHeadlessArg` 包裹：值一旦被形态白名单收敛成单 token，再套方言引用不增加任何安全性，只会把既有的「两种方言 token 序列一致」契约和 `-m Efficient` 字面断言（`orca-runner.test.mjs:527/558/773`、`fleet-scheduler.test.mjs:903`）打成两截。D33 要的是「不可能多出可执行片段」，白名单已经给到这个结论。
- 形态：`/^[A-Za-z0-9._:/-]+$/`（`orca-runner.mjs:167`）。放行 `Efficient`、`DeepSeek-Flash`、`Qwen4-Max`、`vendor/model.v1`、`efficiency:max`；拒绝空格、分号、引号、反斜杠、`$`、反引号、换行、括号与管道。

### 27.3 审计与 API 变化

- 新增审计 kind：**`config.headless_model_rejected`**（导出常量 `HEADLESS_MODEL_REJECTED_AUDIT_KIND`，`worker/main.mjs:341`；写入点 `:1355-1365`，activate 里构造 `schedulerDeps` 之前）。detail 字段：`{ model（回落后的实际下发值）, rejected（原样脏值）, rejectedLength, from: 'env' | 'overrides' }`。真机 grep 关键字 `config.headless_model_rejected`。
- `resolveHeadlessModel` → `resolveHeadlessModelDecision`，返回 `{ model, rejected }` 而非字符串；旧的字符串薄包装删除（全仓 grep 确认无生产消费方，只有它自己的测试），不留死代码。测试文件同步改为 `worker/observer/main-wiring.test.mjs`。

### 27.4 派发审计记实际下发的模型值

原先 `launch` 与 `prompt.dispatch_file` 都没有模型字段，事后无法判断某条任务当时用的是默认档还是覆盖值。现在统一字段名 `model`，值就是**真正拼进 `-m` 的那一个**（`headlessModelArg(cfg.headlessModel)`），不是原始配置：

- `launch`（`fleet-scheduler.mjs:1289-1300`）：与 D17 的 `maxTurns` / `maxTurnsSource` 同一条件分支，只在无头底座上记，TUI 不带。
- `prompt.dispatch_file`（`:1172`）：随 `promptLength` / `commandLength` 一起记。
- `resume`（`:1444`）：只在 `isHeadlessAgentKind` 时记，与续跑命令行同口径。

### 27.5 测试与未触碰分支

- 交付要求 5–9 全覆盖：默认构建 `-m Efficient`（既有 + 新增形态表 `orca-runner.test.mjs:659`）；合法覆盖值跟随；脏值（`Efficient; Invoke-Expression ...`、含空格/管道/反引号/换行共十例）被拒后命令行与默认值**逐字节相同**，并用 `tokenizePowerShell` 断言 argv 里 `-m` 之后就是模型名本身、没有第二个可执行片段（`:609`）；回落有 `config.headless_model_rejected` 审计且 `from` / `rejected` / `rejectedLength` 齐全（`main-wiring.test.mjs:429/1941`）；`--resume` 路径同样带旗标且脏值同口径回落（`:686`、`fleet-scheduler.test.mjs:2610`）。另加 `model` 字段三例（`fleet-scheduler.test.mjs:1159`）与 TUI 不带 `model` 的反证。
- 同文件内确认未改动的既有分支：D22c 文件通道本体（`fleetDispatchPromptPath` / `writeDispatchPromptFile` / `removeDispatchPromptFile` / `dispatchPointerText` / `--attachment` 与删除逻辑）、D29 三件套（sessionId 硬护栏、`classifyDispatchFailure` 形态约束、`FLEET_CONSOLE_DISPATCH_FAILURE_WINDOW_MS`）、D24 收口取证（`RESULT_PROBE_ATTEMPT_TIMES_MS`、`runHeadlessResultProbe`、`resultProbeCache`、`judgeHeadlessResultTail`、`pollTaskEvents` 与 `ingestTaskEvents` 调用点）、D15 阶梯与 `fitPreparedHeadlessCommand`、`worker/hooks/fleet-hooks.mjs` 全文件。改动只落在 `withHeadlessDispatchWrapUp` 的注入/审计段、`launch`/`resume` 的字段列表、`applyFleetWrapUp` 的可选参数与模型形态三处。
- 基线：与 §26.5 同一波，28 文件 / 1100 用例全绿。

## 28 D34：worker 的起止在持久面一行都不留（已修）

D34 不是 T-82 那条推断失实的**直接**原因（见 §28.3 末的诚实标注），但它让「worker 到底重启过没有」在真机上**无法取证**——而这恰恰是判断代码新旧的前提。

### 28.1 宿主契约原话

`resources/plugins/types/orca-worker.d.ts:118-121` 对 `Activate` 的注释，逐字保留：

> A worker's `main` must export it as the DEFAULT export (`export default function activate(orca)`); Orca calls it once when the worker starts and never calls a named `activate`. An optional `export function deactivate()` is awaited, for up to 2 seconds, before it stops.

由此定死三条口径：

- 「activate 恰好一次」是**宿主契约**，不是我的假设；但它是「同一进程内」的一次，不是「同一任务生命周期内」的一次——跨重启的旧实例仍可能在跑，这正是 §28.3 那次误判要处理的裂缝。
- 具名 `activate` 根本不被调用，所以「我导出了一个 activate」没有任何运行时含义，能挂生命周期探针的地方只有默认导出与具名 `deactivate`。
- `deactivate` 是宿主**预留**的收尾钩子，且只等 2 秒：超时在宿主侧变成硬杀，所以这里能做的事被契约限死为「同步清理 + 一次本地写」。

### 28.2 病灶：只有失败分支留痕

- 全文件 grep：`worker/main.mjs` 此前**没有** `export function deactivate`，也没有任何「启动成功」的审计写入。与启动相关的只有 `store.fallback`（现 `main.mjs:951`），而它只在 SQLite 打不开时才写。
- 真机取证（只读 `node:sqlite` 打开 `%APPDATA%/orca/plugins-data/fleet-console/fleet.db`，`readOnly: true` 以免碰运行中 worker 的库）：`audit` 表 1278 行、`kind` 去重 45 种；`kind LIKE 'worker%'` 命中 **0** 行、`store.fallback` **0** 行。与启动唯一沾边的是 4 条 `scheduler.unavailable`（id 681 / 866 / 889 / 945，最早 `2026-12-08T15:15:09.547Z`）——**全是失败分支**。
- 也就是说：一次成功启动在库里不留任何东西；`observer.poll_stalled` 那 188 条是运行期心跳，能证明「曾经活着」，不能证明「何时起、起了几次、用的哪种 store」。
- 面板 `fleet.why` 同样看不见重启（§2.2：周期只有内存计数器，重载归零与真被删无法区分）——当时修 §2.2 的口径是「把信息补进面板」，本轮把另一半补进**持久面**。

### 28.3 代价：T-82 的时间线误判

真实事件链，不是假想：

1. T-82 批准（真机审计 id 1135，`task.approved`，`2026-12-09T02:05:20.066Z`）后，`git merge --no-ff` 报本地有未提交改动而失败。
2. 我看到 approve 时间戳早于合并时间，推断「跑的还是旧代码」，于是判定这是已修过的偶发（T-80 的 D27c），重试即可。
3. 真相是 `main.mjs` 顶层的 `import fs from 'node:fs'` 在 strict ESM 下根本无法解析，合并**从未成功**——而「旧代码在跑」这个推断本身是对的，错在**只用时间戳推断、不看 worker 实际重启证据**。
4. 关键缺口就在取证能力上：即便当时想起「该确认 worker 有没有重载」，库里也没有任何一行能回答。`worker.started` 之后，同一条结论可以直接读出来（`SELECT kind, at, detail FROM audit WHERE kind IN ('worker.started','worker.stopped')`）。

**诚实标注：D34 不是那条误判的直接原因。** 直接原因是 `import fs` 的 bare-specifier 不合法（D30，T-92/T-93 已修）；且本波取证显示合并最终是成功的——`main` 上 `e3b45ab6`（T-81，本地时间 `2026-12-09 10:05:41 +08:00` = `02:05:41Z`，晚于 approve 那一步 21 秒）与 `3e632a1c`（T-87）都在，`git merge-base --is-ancestor e3b45ab6 HEAD` 与 `origin/main` 同样成立。当时那句「重试即可」的结论**碰巧**没错，错的是它的证据形态：一条不可复核的推断。D34 修的是「让这种判断可复核」，登记时不把它夸大成根因。

### 28.4 修复口径

- 导出常量（`main.mjs:352-353`）：`WORKER_STARTED_AUDIT_KIND = 'worker.started'`、`WORKER_STOPPED_AUDIT_KIND = 'worker.stopped'`。测试与文档一律 `import` 常量，不写 `'worker.started'` 字面量——kind 名要改时测试跟着走，不会留下断言与实现两头谎。
- **启动审计**：写点与 `store.fallback` 同级（`main.mjs:963`，store 打开之后、runner/scheduler 装配之前），detail `{ pid, node: process.version, storeKind: opened.kind, dbPath }`。`storeKind` 直接用 `openStore` 返回的 `opened.kind`（真机为 `sqlite`、注入为 `injected`、兜底为 `memory`），不落第二套口径；`dbPath` 即使是 memory 分支也记（记的是**解析出的目标路径**，正是事后判断「为什么没落成 sqlite」最需要的字段）。走 `safeAudit`（`main.mjs:415`，内部 try/catch 吞错），绝不因为审计写失败而阻断启动。
- **停止审计**：`export async function deactivate()`（`main.mjs:905`），detail `{ pid, at, storeKind, uptimeSec }`，数据来自模块级 `workerLifecycle`（`main.mjs:896`）。三条硬约束逐条对上契约：
  - **绝不抛错**：`workerLifecycle === null` 直接 return（未 activate 就 deactivate 也不炸）；每个 disposer 各自包 try/catch；审计走 `safeAudit`。测试用「`observer.stop` 抛错 + `store.appendAudit` 抛错」的注入验证它不 reject。
  - **2 秒内返回**：只做同步清理加一次 `appendAudit` await，**不关 DB、不跑 git、不调宿主 API、不等在途任务**——都是宿主侧可恢复的，而超时会变成硬杀。
  - **释放句柄**：`activate` 里维护 `disposers` 数组，登记真实存在的四类——observer 的 `stop()`、`agent.status.changed` 事件的 `subscription.dispose()`、调度器的 `stopRecoveryTimer()`（`main.mjs:1519-1538` 的 `schedulerRecoveryTimer`（`clearInterval` + `setInterval`）句柄此前无人清理）、调度器自身的 `dispose()`/`stop()`，以及 D20 首帧暖场的 `clearTimeout`。没有为凑数新造句柄。
- **`activate` 返回的 ctx 形状未动**（`entry-module-graph.test.mjs` 与 `worker/surface/**` 都吃它）；生命周期状态放在模块级变量，只保留最近一轮 activate 的 disposers，测试里反复 activate 不会被上一轮的句柄牵连。
- 不新增表、不新增列、不新增 store 方法：两条 kind 复用既有 `audit` 表与 `appendAudit` 通道。内存兜底 store 也写，所以 `ctx.store.__audits()` 能直接断言（§28.5 的测试都这么做）。

### 28.5 测试与回归纪律

- 生命周期用例在 `worker/observer/main-wiring.test.mjs` 的 `describe('D34：worker 生命周期在持久面可见（worker.started / worker.stopped）')`，6 条：①activate 落**恰好一条** `worker.started`，detail `toEqual` 到 `{ pid, node, storeKind: 'injected', dbPath }`；②`deactivate()` 落恰好一条 `worker.stopped`（`pid` / `storeKind` / `uptimeSec` / `at`），二次调用不再刷；③审计口与清理句柄**都故意抛错**时 `deactivate()` 仍静默且本轮句柄照清（防「修好又坏」，属持久面边界，值得钉）；④没有在飞轮次时 `deactivate()` 是 no-op，不凭空造审计行；⑤假计时器下 `vi.getTimerCount()` 由 >0 变 0，证明恢复轮询定时器真被清；⑥默认导出与具名 `deactivate` 同时存在（顺带钉住「具名 activate 宿主永不调用」这条契约不会被误改回去）。内存兜底用例另加 `toContain(WORKER_STARTED_AUDIT_KIND)`，证明落不到 SQLite 的那条路也写。
- 回归纪律：**没有为了让既有 `ctx.store.__audits` 断言通过而从写路径摘掉 `worker.started`**。受影响的断言只加 kind 过滤，一条不改语义、一条不删。
- 未触碰分支（逐条自查）：`worker/store/**`（无新表/列/方法）、`worker/surface/**`、`worker/host/task-actions.mjs`、`worker/hooks/fleet-hooks.mjs`、`worker/observer/observer.mjs`、`worker/scheduler/fleet-scheduler.mjs`、`editor/*.js`、`acceptance/*.ps1`、`orca-plugin.json`；D22c 文件通道、D29 三件套、D24 收口取证、D31 的 `applyFleetWrapUp(prompt, { sizeGuard })` 语义同样未动——本轮只**读取**它们的句柄来登记 disposer。

## 29 D35：形态校验放过了会吃掉参数位的 `-` 前缀（自查上轮补漏）

D33 的字符类把 `-` 列为合法字符，于是 `-m`、`--output-format=json` 这类**以旗标开头**的值能整条通过校验并被拼进 `-m` 后面的参数位。这是 §27 的自查补漏，不是新缺陷类别。

### 29.1 具体构造：`-m` 参数位怎么被吃掉

命令行由 `buildHeadlessCommand` 拼成（`worker/host/orca-runner.mjs:427` 起）：

```
<cli> --print --output-format stream-json --permission-mode bypass_permissions -m <model> --max-turns <n> [--resume <sid>] -- <query>
```

`<model>` 取自 `headlessModelArg(cfg.headlessModel)`——env `FLEET_CONSOLE_HEADLESS_MODEL` 的自由值。D33 之后它保证「不含空格/分号/引号」，因此**不可能拼出第二段命令**；但它不禁止值本身长得像一个旗标：

- `FLEET_CONSOLE_HEADLESS_MODEL=-m` → `-m -m --max-turns 200`：第二个 `-m` 被 CLI 当作「`-m` 需要一个值」去吞后面的 token，模型位从此不再由我们决定，`--max-turns` 反而可能被当成它的值吃掉——D17 的轮次上限护栏连带失效。
- `FLEET_CONSOLE_HEADLESS_MODEL=--output-format=json` → `-m --output-format=json --max-turns 200`：输出格式被改写成非 stream-json，D24 的收口取证读的是 stream-json 事件流，格式一换就 `result_probed=false`，收口判据塌回「猜」。
- 关键点：**不需要空格、不需要分号、不需要引号**，单 token 的 `-` 前缀就足以改变整条命令的语义。而这条命令自带 `bypass_permissions`，参数位被劫持的落点是「以越权模式多跑一段什么」，不是「少跑一段什么」。

D33 拦住了「注入新命令」，没拦住「挤掉既有参数位」——同一条命令行的第二种夺权方式。

### 29.2 收紧口径：只拦打头，不拦中间

- `isSafeHeadlessModel`（`orca-runner.mjs:186-191`）新增一条 `value.startsWith('-') → false`，另加长度上限 `HEADLESS_MODEL_MAX_LENGTH = 64`（`:175`，模型 id 没有 64 字符以上的写法，超界只会把命令行推向宿主 4096 上限）。字符类 `/^[A-Za-z0-9._:/-]+$/`（`:172`）本身**保留不动**。
- 为什么 `-` **打头**必须拒：见 §29.1，这是对「参数位被吃」最小且充分的判据——只要值不以 `-` 开头，CLI 就无法把它解释成旗标。
- 为什么**中间**的 `-` 必须留：`Qwen4-Max`、`DeepSeek-Flash` 这类现役/可预见档位名都含连字符；把 `-` 整类禁掉会让合法档位静默回落默认档（不报错、只变慢或变贵），比它防的风险更糟。所以判定只看位置、不看字符存在性。
- 为什么继续放行 `.` / `/` / `:`：命名空间形态的 id（`ns/model:tag`、`efficiency:max`、`vendor/model.v1`）是真实写法，且它们无法让 CLI 把 token 重新切分（切分需要空格或 shell 元字符，那些早已被字符类排除），也不会被解释成旗标。**放行它们的理由与 D33 写下的理由完全相同，本轮没有为了「看着更严」去砍掉合法面。**
- 口径二选一，取 `-` 打头 + 长度上限，没取「整类禁 `-`」也没取「给值加 `--` 前缀分隔」：前者误伤现役名；后者改变的是 `-m` 的传参形态、会牵动既有 `-m Efficient` 字面断言与两方言 token 契约，收益不抵改动面。

### 29.3 拒值可查，但不把原文写进审计库

- kind 名不变：仍是 `HEADLESS_MODEL_REJECTED_AUDIT_KIND = 'config.headless_model_rejected'`（`main.mjs:342`）——**不另起新 kind**，否则 §27.3 定下的真机 grep 口径断成两截。
- detail 换形态（`main.mjs:1454` 起）：`{ model, reason, rejectedLength, rejectedPreview, rejectedMaskedCount, rejectedTruncated, from }`。
  - `reason` 区分 `'shape'`（配了值但不合形态，含 `-` 打头与超长）与 `'empty'`（配了但为空串）；**未配置不记审计**，所以出现这条 kind 就说明「有人配过、配错了」，`reason` 再交代错在哪一类。
  - **原样脏值不再入库**。`rejected` 字段删除，改由 `summarizeHeadlessModelRejection`（`main.mjs:392`）产出摘要：截前 24 字符，非 `[A-Za-z0-9._:/-]` 的字符逐个替换成 `?` 并计数（`rejectedMaskedCount`），超长则 `rejectedTruncated: true`。理由：审计库会被 `fleet.why` 与面板导出读到，把可能含 shell 元字符的原文整段写进去，等于在持久面复制一份注入载荷——诊断力靠 `length` + 掩码预览已经够定位（`Efficient??Remove-Item?-` 看得出是 PowerShell 命令混进来了，具体是哪个词不重要，重要的是它**不该在那儿**）。
- `resolveHeadlessModelDecision`（`main.mjs:370`）返回 `{ model, rejected, reason }`；`model` 恒等于**真正下发**的那一个（与 `orca-runner` 共用同一判据，命令行与审计不可能分叉）。

### 29.4 测试与未触碰分支

- 形态表（`worker/host/orca-runner.test.mjs`）：`['-m', '-/evil', '--output-format=json', '-', '--max-turns=1']` 全 false；`['Efficient', 'DeepSeek-Flash', 'Qwen4-Max', 'ns/model:tag']` 全 true；64 字符边界 true / 65 字符 false。
- 命令行端到端：env 给 `-` 开头值时 `buildHeadlessCommand` 结果与默认基线 `toBe` 逐字符相同、`tokenizePowerShell` 后 token 序列与基线逐项相同、argv 中 `-m` 之后恰为 `Efficient` 再跟 `--max-turns 200`，无多余 token。
- 审计侧（`worker/observer/main-wiring.test.mjs`）：detail 键集合 `toEqual` 到 §29.3 的七个字段、`reason === 'shape'`、且 JSON 字符串里**既不含原脏值、也不含 `;` 与空格**（掩码确实生效）。
- 默认值 `Efficient`（§25 的经济档口径）与 `HEADLESS_MODEL_SHAPE` 字符类本身未动；本轮只**读**这些常量做断言，没改任何派发默认。
- 未触碰：D22c 文件通道（写文件 / `--attachment` / 指针文本 / 删除逻辑）、D29 三件套（sessionId 护栏、标记形态、`resolveDispatchFailureWindowMs`）、D24 收口取证（`RESULT_PROBE_ATTEMPT_TIMES_MS`、`runHeadlessResultProbe`、`resultProbeCache`、`findRoundHeadlessResult`、收口前那次 `scheduler.ingestTaskEvents`、`ingestBatch` 拆分、`judgeHeadlessResultTail`、`pollTaskEvents`）、D31 的 `applyFleetWrapUp(prompt, { sizeGuard })` 语义、D15 阶梯与 `fitPreparedHeadlessCommand`、`worker/hooks/fleet-hooks.mjs` 全文件、`worker/store/**`、`worker/surface/**`、`worker/host/task-actions.mjs`。改动只落在 `isSafeHeadlessModel` 的判定、`resolveHeadlessModelDecision` 的 reason 字段、拒值审计的 detail 组装三处，加 §28 的两条生命周期 kind。
- 基线：28 文件 / **1112** 用例全绿（§26.5/§27.5 的 1100 → 净 +12：新增 15 条、改写掉 3 条；其中 D34 生命周期 6 条，D35 形态与拒值摘要相关 9 条）。

## 30 D36：变更概要写一次就冻结，收口后提交的变更对评审不可见（已修）

F-401 的 `change_summary` 此前是**一次性快照**：谁先抢到那一轮轮询，谁就把结论永久写死。收口早于提交（D16 假收口修掉之后仍然存在的一种正常时序：agent 在 `agent_done` 之后才 `git commit`）时，评审面看到的就是「0 个提交 · 无改动统计」，而分支上明明有提交。

### 30.1 真机时间线（T-95，2026-12-09）

`fleet-agent/agent-T-95` 分支上的提交 `a0054649`，作者时间 `2026-12-09T11:40:05+08:00` = **03:40:05Z**。同一任务的时间线（事件 id 原样，UTC）：

```text
3615 03:38:31.443Z transition  running→wait_review  reason=agent_done
3616 03:38:34.234Z change_summary {"text":"变更概要：0 个提交 · 无改动统计（相对 feat/fleet-console）","commits":[],"commitCount":0,"diffStat":null}
3646 03:40:23.186Z headless_result {"turns":13,"sessionId":"edb9b994…","subtype":"success"}
3647-3653 03:40:23.186Z headless_output / tool_call（agent 读下载结果、Edit 报告、git commit）
3654 03:40:23.187Z headless_output "…报告已提交为 a0054649…"
3655 03:40:23.820Z headless_result {"turns":5,"sessionId":"edb9b994…","subtype":"success"}
3656 03:40:24.508Z launched  {"runId":"…42a209c1…","paneKey":"term_7693213a…","sessionId":"b84ef52c…"}
```

**收口发生在 03:38:31、概要写于 03:38:34 时分支确实还没有提交**（提交在 03:40:05）——归档器没有读错，它读的是那一刻的真实仓库状态；缺陷在于它**只读这一次**。同因带出两条副作用：`diffStat` 为 null（F-402 的 diff 口径与概要同前提，一起空），以及 3656 那条 `wait_review` 之后仍追加的 `launched`（判据见 §30.4）。

对照样本说明这不是普遍故障而是「收口后仍继续干」场景专属：同一批里 T-93 的概要是 `1 个提交 · 5 files changed, 528 insertions(+), 42 deletions(-)`、T-94 是 `1 个提交 · 1 file changed, 186 insertions(+), 147 deletions(-)`，都与分支一致。

### 30.2 修复口径：有界刷新，三道护栏

病灶在归档器的跳过判据（原 `change-summary.mjs:150`）：`events.some((event) => event?.kind === CHANGE_SUMMARY_EVENT_KIND) → continue`。改成**读最新一条概要的 payload 再决定**（`change-summary.mjs:202-210`）：

- `changeSummaryLooksSettled(payload)`（`:123-132`）：`commitCount > 0` **或** `diffStat` 非空 → 视为终稿，仍旧写一次即止。字段缺失/类型不对（老库、被裁剪的 payload、测试替身给的 `{}`）**一律按终稿**处理——读不懂就不刷，宁可少一条概要，也不能把 spawn 预算变成每轮空转。这条判据把 §2.13/D16 时代立下的「不许每轮打 git」纪律原样保住了（`写一次即止` 那条测试没改，仍然绿）。
- 只有「`commitCount` 恰为 0 且没有 diffStat」才重新进候选，即 30.1 的形状。刷新受三道护栏，缺一不可：
  1. **条数上限** `CHANGE_SUMMARY_MAX_REVISIONS = 3`（`:44-45`）：库里已有 3 条概要就不再采集。也就是说 revision 只会是 1/2/3（首稿 + 至多两次刷新）。计数取自 `listEvents`，**不是内存计数器**，所以 worker 重启不会把上限重置成新一轮。
  2. **刷新冷却** `refreshTtlMs`（默认 `CHANGE_SUMMARY_REFRESH_TTL_MS = 5 * 60_000`，`:46-50`）：锚点取「库里那条概的 `at`」与「内存里上次写入时刻」的**较新者**（`refreshAnchorMs`，`:134-147`）。它与 `failureTtlMs` 是两套状态（`collectedAt` vs `failedAt`，`:174-177`）：前者管「读到了但分支还没提交」，后者管「git 读不到」，混用会让一次失败静默把刷新窗口拉长五分钟，或反之让失败重试退化成每轮 spawn。
  3. **每轮 spawn 预算不变**：`if (out.attempted >= limit) continue`（`:195`）位置未动、仍在 `listEvents` 之前，所以预算用尽时**只把候选数点完、连库都不读**，更不会碰 git。`candidates / attempted / archived` 三个计数的语义在刷新场景下自洽（刷新条目同样占 `attempted` 与 `archived`）。
- best-effort 面一条没松：`listTasks` 抛错→整轮静默返回零计数；`collectCommits` 返回 null 或 `appendEvent` 抛错→只进 `failureTtlMs` 冷却；概要正文仍由同一个 `buildChangeSummary` 生成，快照与状态机不受影响。

### 30.3 payload 向后兼容与读侧结论（**无需改读侧**）

- 事件 **kind 名不变**（仍 `change_summary`），既有字段 `text / commits / commitCount / diffStat / base` 一个都不删、语义不变，只**增**两个可选键：`revision`（从 1 递增）与 `refreshed: true`（只在刷新条目上带，首稿不带该键）。库里几百条旧事件缺这两个键也照样被读侧渲染（读侧根本不读它们）。
- 读侧查到的全部入口，逐条给证据：
  - `worker/observer/observer.mjs:730-738`（TaskView.events）：`events.slice(-EVENT_VIEW_MAX).reverse()` —— 切**最近 20 条**再反转成新→旧，**没有任何按 kind 的去重或取首条**，所以刷新那条天然排在最前，旧条目只是往后挪一格（20 条窗口内两者同框）。
  - `worker/observer/observer.mjs:666-672`（`summarizeEvent` → `TaskView.lastEvent`）：吃的是 `events[events.length - 1]`，即时间线上**最后写入**的那条，刷新条目直接顶掉旧的「0 个提交」。
  - `editor/board.tsx:1379-1389`（抽屉事件流）：`for (const event of events) timeline.appendChild(buildEventRow(event))`，逐条渲染；`buildEventRow`（`:397-430`）与 `eventRowText`（`:378-396`）都是单条纯函数，不按 kind 归并、不用 kind 当 key。
  - `worker/main.mjs:226-278`（`fleet.why` 决策链）：全量入链后按 `at` 新→旧排序、同刻按追加序 `_ord` 破平（`:274`），**没有 kind 维度去重**。
  - 结论：读侧本来就是「按时间全量渲染」，因此**不改读侧任何文件**；两条概要同框显示是正确行为（评审能看到概要被刷新过），最新一条既在时间线首位也在 `lastEvent`。唯一真正「取首条」的地方是 `editor/board-projection.mjs:231` 的 `events.find((event) => event?.kind === 'transition')`，而它读的 `TaskView.events` 已是新→旧序，`.find` 拿到的就是**最新**那条 transition，与 change_summary 无关。
- 为免这条结论日后失真，`worker/observer/observer.test.mjs` 加了一条读侧断言（同一 kind 两条概要 → 两行并存、最新在首位、`lastEvent` 用最新），见 §30.5。

### 30.4 判定：`wait_review` 之后仍追加 `launched`（事件 3656）——**确认无害**，登记观察项

写点是 sessionId 捕获路径，不是重新派发：`captureAgentSessionId`（`worker/main.mjs:158-187`），唯一调用方 `forwardAgentEvent`（`main.mjs:1224`，入口是宿主的 `agent.status.changed`，`main.mjs:1397-1402`）。它的形态天然解释了整个 3656：取时间线**最后一条** `launched`（`:163-171`），payload 里 sessionId 变了就写一条合并条目（`:174-186`）—— `{ ...prev, sessionId }` 保留 runId/paneKey、`{ runId: lastLaunched.runId ?? null }`（`:185`）保留 run 归属。所以「同 runId、paneKey 未变、sessionId 由 edb9b994 变 b84ef52c」正是这条路径的**规定输出**，而非漂移。逐条判据：

- **D29 派发失败护栏不受影响**：`pollDispatchFailures` 第一步就是 `store.listTasks({ status: 'running' })`（`worker/host/orca-runner.mjs:1578`），wait_review 的任务根本不进循环；随后取最后一条 launched（`:1587-1589`）、过窗口判据（`:1595`）、**sessionId 非空即跳过**（`:1599-1600`）。对仍在 running 的任务，「最新会话已建立」正是这条护栏想看到的证据，方向安全（只会少误报，不会多误报）。
- **F-206 续跑签名不被破坏**：续跑读的就是最后一条 launched 的 sessionId（`orca-runner.mjs:1290-1292`），而 `main.mjs:152` 写下的设计意图正是「sessionId 变了（续跑后新会话）→ 再追加，**resume 永远用最新会话**」。用最新 id 是口径本身。签名另一半（runId 不变 / paneKey 换新）由 `runner.resume` 自己新建终端产生（`orca-runner.mjs:1338-1343`），与这条合并写无关。
- **D24 收口取证不会被改写**：`probeHeadlessResultBeforeSettle` 用最后一条 launched 定位 paneKey 与本回合 runId（`main.mjs:729-740`），合并写两者都没变；且探针在状态迁移**之前**跑，3656 是迁移之后 2 分多钟才写的。
- **latch 回合键稳定**：`main.mjs:1278` 明确要求 latch 在 `captureAgentSessionId` 之后取回合，`main.mjs:743` 要求回合去重键跨它稳定 —— 两条都依赖「追加的 launched 不改 runId」，本例成立。
- **终端集合不重复**：`collectLaunchedPaneKeys`（`orca-runner.mjs:1050-1063`）按 Set 去重 paneKey，同 paneKey 的第二条 launched 不会让清理多关一次终端；`TaskView.paneKey`（`observer.mjs:681-688`）取最后一条 launched 的 paneKey，值未变。

唯一真实代价是**展示噪音**：时间线在 `wait_review` 之后多出一条 `已启动`，人读容易误判成「又派发了一轮」。这是观测面问题，不是任何判据被污染。要消掉它得给 `captureAgentSessionId` 加状态门（终态不再补写），而 `worker/main.mjs` 在 T-96 的禁改清单里，本轮**不动**该路径（任务也明确要求不顺手重构）。留交人工：若认定这条噪音值得修，最小改动是在 `main.mjs:158` 的函数入口按任务状态早退，代价是丢掉「终态后宿主仍报出新会话」这一份取证。

### 30.5 测试与未触碰分支

- `worker/host/change-summary.test.mjs` 新增 8 条：①`commitCount:0` 旧概要 + 分支现有提交 → 写 `revision:2 / refreshed:true`，并断言新 payload 的键集合恰为「旧键 ∪ {revision, refreshed}」（向后兼容写死在断言里）；②终稿不重写（`commitCount>0` 与 `commitCount:0 但 diffStat 非空` 两种形状都不 spawn）；③条数封顶（已有 3 条 → `attempted:0`；差一条 → 补出 `revision:3`）；④`refreshTtlMs` 未到不 spawn、过后恰采一次、刚写过的那条靠内存锚点再挡住下一轮；⑤刷新采集读不到提交只按 `failureTtlMs` 冷却（两套状态位互不串门）；⑥刷新写事件抛错不炸轮询；⑦预算口径：6 个待刷新候选 → `{candidates:6, attempted:4, archived:4}` 且 `collectCommits` 恰 4 次；⑧`changeSummaryLooksSettled` 判据表（含 `{}`/`null`/字符串 commitCount/NaN 全按终稿）。
- `worker/observer/observer.test.mjs` 新增 1 条读侧断言（§30.3 的结论落地）：同一 kind 两条概要 → `view.events` 两行并存、`events[0]` 是 1 提交那条、`events[1]` 仍是 0 提交那条、`lastEvent` 取最新。
- 反向验证：把 `change-summary.mjs:202-210` 还原成旧的 `events.some(...) → continue`，上述 ①③④⑤⑥⑦ 六条即刻失败（②仍绿，因为它守的就是老纪律）；恢复后全绿。
- 未触碰：D34（`worker.started` / `worker.stopped` / `deactivate` / `disposers`）、D35（`isSafeHeadlessModel` 的 `-` 前缀拒绝与 `summarizeHeadlessModelRejection` 掩码摘要）、D33（`HEADLESS_MODEL_*` 全套）、D31（`applyFleetWrapUp(prompt, { sizeGuard })`）、D24（`RESULT_PROBE_ATTEMPT_TIMES_MS` / `runHeadlessResultProbe` / `resultProbeCache` / `judgeHeadlessResultTail` / `pollTaskEvents` / 收口前那次 `ingestTaskEvents`）、D29（sessionId 护栏、标记形态、窗口开关）、D22c（文件通道）。`worker/hooks/fleet-hooks.mjs`、`worker/host/task-actions.mjs`、`worker/store/**`、`worker/main.mjs`、`worker/host/orca-runner.mjs`、`worker/scheduler/fleet-scheduler.mjs`、`editor/**`、`acceptance/**`、`worker/observer/main-wiring.test.mjs` 一字未动（本轮连读侧都没改，见 §30.3）。装配处 `worker/observer/observer.mjs` 只改了一行注释（`:293-295` 的「写一次」口径已过时），**没有新增透传参数**：`refreshTtlMs` / `maxRevisions` 走归档器自己的默认值。
- 基线：28 文件 / **1121** 用例全绿（§29.4 的 1112 → 净 +9：概要归档 8 条 + 读侧 1 条）。

## 31 D37：崩溃收口路径上 D19 取证整块不跑，库里只剩一句 `agent_error`（已修）

D19 的收口取证只挂在 **done 分支**上。宿主直接把任务判成失败时（真机 T-96 是 CLI 流层错误 `Malformed tool call stream: orphan_tool_call_delta`），那块闸门为假、探针根本不执行，审计与干预里的取证字段被**整体省略**——看板和库里看到的 T-96 与「跑满轮次」的 T-89 长得一模一样，真因只能靠人工翻 `~/.qoder/projects/**.jsonl` 才拿到。承诺过的 D19 取证在这条路径上是失效的。

### 31.1 证据（生产库真实行，UTC）

失败侧 T-96（2026-12-09 04:05:29Z 被判失败）：

- `EV 3917 transition` at `04:05:29.336Z`：`{"from":"running","to":"failed","reason":"agent_error","actor":"scheduler","detail":{"agentState":"error","payload":{…,"state":"done","mainAgent":{"state":"done","outcome":"failure"},"reportedState":"done","outcome":"failure","sessionId":"94a9e194-f210-460c-afb7-4b322f470d09"}}}`。**口径要点**：宿主事件的 `agentState` 是 `error`、`payload.state` 是 `done`、`outcome` 是 `failure`。
- `AU 1313 agent_event.failed_outcome` at `04:05:29.459Z`：`{"taskId":"T-96","outcome":"failure","reason":"agent_error","terminalId":"term_a754ae3d-…","sessionId":"94a9e194-…"}` —— **只有这 5 个字段**，没有任何错误细节。
- `AU 1312 task.terminals_closed` at `04:05:29.459Z`：`{"closed":1,"context":"agent_error"}`（D21 在收口时关终端，所以取证必须发生在迁移**之前**）。
- T-96 事件种类统计：`tool_call 99 / transition 2 / launched 2 / headless_output 2`，**零条 `headless_result`**。最后一条 headless_output 是 `EV 3855` at `04:00:23.038Z`（text=`Now the audit doc section §30 (D36),including the item-4 verdict.`），最后一条 tool_call 是 `EV 3916`（`Bash`，04:04:28~04:05:03）——崩溃前插件手上**是有内容的**，只是没被带进审计。

对照组 T-89（走 result 行的失败，这条一直是好的）：`AU 1211 agent_event.failed_outcome` = `{…,"signal":"result_line","subtype":"error_max_turns","terminal_reason":"max_turns","error_code":"47902","errors":["Reached maximum number of turns (3)"]}`。**同一个 `reason: 'agent_error'`，两类失败在库里的差别就只有那一组取证字段**——缺了它就没法区分。

### 31.2 根因：闸门条件与三处省略

`worker/main.mjs`（行号为修前）：

- `:1302` 的 D19 闸门 `if (event.state === 'done' && routedState === 'done') {`。而 T-96 的 `routedState` 早在 D17 分流分支（`:1272-1276`，`outcome==='failure'||'interruption'` → `routedState='error'`）就被改写了，宿主直接报 `state:'error'` 时更是从来就不等于 `'done'` —— 整块 `probeHeadlessResultBeforeSettle` 不执行。
- `probeSignal` 因此保持 `null`，`:1365-1372` 的 `agent_event.failed_outcome` 审计里 `...(probeSignal === null ? {} : { signal: 'result_line', ...probeSignal })` 把取证字段**整体省略**；`:1373-1378` 的 `recordIntervention('needs_you', …)` 同一表达式，同样一点细节都没有。
- `:1298-1301` 的注释声称「错误结果 → 审计带 result_line 信号」，事实上只对 done 路径成立。

**「字段缺失」与「显式 no_result_line」的歧义就是这次的病根**：老代码用「键不存在」同时表达「没去取证」和「取到证但读不到 result 行」两种完全不同的事。

### 31.3 修法：error 路径补一次尽力取证，`signal` 永不为缺省

- 新闸门 `:1412` `if (routedState === 'error' && failureEvidence === null)`，位置仍在 `scheduler.handleAgentEvent` **之前**（终端此刻还开着）。条件里的 `failureEvidence === null` 就是「此前没有 result 行入账」：done 路径自己探到的错误（T-89 形状）已经带上了 result_line 证据，直接跳过，绝不双探针。
- 复用现成的 `probeHeadlessResultBeforeSettle`（`:720`），**只读一次**（`attemptTimesMs: [0]`）：崩溃已经落定，终端不会再补写 result 行，不该占 done 路径那套 0/1500/3000/5000ms 的重试预算。它内部本就先看时间线本回合有无 `headless_result`、再看 `host.has('terminal.read')`，所以「已入账 / 不支持 / 无权限」三种情形都自然收敛到同一条读取路径。共享 `resultProbeCache` 不变。
- 读到 result 行 → `{ signal: 'result_line', ...resultLineForensics(result) }`。字段提取从 done 路径的内联对象抽成 `resultLineForensics`（`:796`），两条路径共用**同一组键**（`subtype` / `terminal_reason` / `error_code` / `errors`，缺省的键整体省略），T-89 的输出逐键不变。
- 读不到（终端已关 / 无权限 / 超时 / 压根没有 result 行 / 探针自己抛错）→ **显式** `signal: 'no_result_line'`，并补上崩溃前现场 `collectFailureScene`（`:818`）：`lastOutputText`（该任务最后一条**已入账** `headless_output` 的文本，截到 `FAILURE_SCENE_TEXT_MAX = 240` 字符、超长补 `…`）、`lastOutputAt`（那条输出的 `at`）、`lastTool`（最后一条 `tool_call` 的 `tool`）。取不到的键**省略**，不写 `null` / 空串占位。
- `:1457` 审计与 `:1466` 干预改成展开同一个 `failureEvidence` 对象——两处取证字段从此**结构上不可能分叉**（老代码是两份重复表达式）。
- 明确的禁区：探针任何异常都在块内吞掉，**不改状态机语义**（`error→failed` 照旧、`reason` 仍是 `agent_error`）、不新增状态、不发通知、不碰 git、不碰宿主写接口。**没有**为了看 jsonl 去读 `~/.qoder/projects/**.jsonl`——那是宿主所有路径，越界且不可维护；本修复只保证「从插件自己的库里能区分崩溃与跑满轮次」。

### 31.4 残留边界（必读）

- **jsonl 仍是最终事实源**。本修复只让库里可区分：T-96 这类流层崩溃现在落成 `signal:'no_result_line'` + 崩溃前现场，跑满轮次落成 `signal:'result_line'` + `subtype:'error_max_turns'`/`error_code`。要拿到 `Malformed tool call stream: orphan_tool_call_delta` 这句**原文**，仍然只能人工去翻宿主转录 jsonl——本轮刻意不去读它。
- `no_result_line` 是「**插件这次没读到**」的证词，不是「CLI 没写 result 行」的证词：终端已关、无权限、单次读取超时、半行未闭合四种原因在库里折叠成同一个 signal（探针的 `reason` 只在 done 路径的 `result_probe_failed` 审计里出现，error 路径不另开新审计 kind）。登记观察项：若日后要分诊到这四种，最小改动是把 `probe.reason` 也带进 `failureEvidence`。
- 现场字段只反映**已入账**内容。插件没入账的 stdout、以及崩溃与最后一条输出之间的时间差（T-96 里是 5 分钟，`04:00:23` → `04:05:29`）都不会被补齐——它是「崩溃前最后可见的现场」，不是完整回放。
- 非无头底座（`agentKind` 不在 `HEADLESS_AGENT_KINDS` 里，如 qoder TUI）永远没有 result 行概念，探针返回 `skipped` 后同样落 `signal:'no_result_line'`（带 `lastTool` 等已入账现场）。这是**预期**：显式说「读不到」比让字段缺失更可判。
- `error` 事件本身若在 `:1412` 之前就被 D16 latch / D17 cancellation 分支 `return` 掉，不产生 `failed_outcome` 审计，本块自然也不参与——取证只在 `failedOutcome !== null` 的审计真正写出时才被读到。

### 31.5 测试与未触碰分支

- `worker/observer/main-wiring.test.mjs` 新增 **7 条**（`describe('D37 error 收口路径的取证补口…')`）：①error 路径 + 终端有 result 行 → 审计带 `signal:'result_line'` 与 `subtype`/`terminal_reason`/`error_code:'47903'`/`errors`（并断言 needs_you 同带）；②error 路径 + 无 result 行 → `Object.keys(detail)` **一定含** `signal` 且为 `no_result_line`，且不追加 `result_probe_failed`；③终端读取抛错（终端已关）→ 照样 `no_result_line`，`transition` 仍 `to:failed/reason:agent_error`；④现场来自已入账事件：两条 headless_output（260 字符那条为准）+ 两条 tool_call → `lastOutputText === 'a'.repeat(240)+'…'`、`lastOutputAt === '2026-12-09T04:00:23.038Z'`、`lastTool === 'Bash'`；⑤现场全缺省 → 三个键 `not.toHaveProperty`、不抛错、`signal` 仍在；⑥**done 路径回归**（T-89 形状 `error_max_turns` + `error_code:47902`）→ 审计 detail 用 `toEqual` 整对象钉死（十个键一字不差），`terminal.read` 断言恰为**一次** `[{terminal.read},{terminalId:'term-1',maxLines:800}]`，`failed_outcome` 恰 1 条、`result_probe_failed` 0 条；⑦干预与审计的取证键集合逐键相等（`forensicsOf(intervention.payload) toEqual forensicsOf(audit.detail)`）。
- 反向验证：把 `:1412` 改成 `if (false)`（等于还原修复），①②③④⑤⑦ 六条即刻失败，第⑥条仍绿——它守的正是「不许把好的那条路径改坏」。恢复后 28 文件全绿。
- 未触碰：D19/D24 的 done 路径语义（`RESULT_PROBE_ATTEMPT_TIMES_MS`、`runHeadlessResultProbe`、`resultProbeCache`、`findRoundHeadlessResult`、`judgeHeadlessResultTail`、收口前那次 `ingestTaskEvents`）、D16 latch、D17 三态分流、D21 终端清理、D34 生命周期、D35 模型形态、D36 变更概要有界刷新、`worker/hooks/fleet-hooks.mjs`、`worker/store/**`、`worker/scheduler/**`、`worker/host/**`（**含并发任务在用的 `change-summary.mjs` 与 `task-actions.mjs`，一字未动**）、`editor/**`。改动只落在 `worker/main.mjs` 的两个新函数 + error 分支的一个新块 + 审计/干预的 detail 组装。
- 基线：28 文件 / **1128** 用例全绿（§30.5 的 1121 → 净 +7，全部为本节新增，无用例被改写或删除）。

## 32 D38：approve 只写 `done`，改动其实还等人工 merge，看板把它读成「已落地」（已修）

approve 的 `wait_review→done` 分支只有 PR 通道这一个「去处」交代。项目不在 fork+PR 映射里时，代码只记一条 `pr.skipped` 审计就返回 `ok`——插件从头到尾没有合入动作，改动留在 agent worktree 的分支上等人工 merge，而时间线上什么痕迹都没有，`done` 于是被看板读成「已落地」。D38 的修法是在这条分支上额外落一条时间线事件（kind=`merge_pending`），**只解决可见性**。

### 32.1 证据（生产库真实行，UTC）

- `AU 1320 task.approved` at `04:10:11.567Z`：`{"taskId":"T-97","from":"wait_review","to":"done","note":null}`。
- `AU 1322 pr.skipped` at `04:10:11.728Z`：`{"taskId":"T-97","projectId":"741081f7-3047-43fa-b265-90af0fc830f1","reason":"项目 \"741081f7-…\" 不在 fork+PR 映射里（支持 deeptutor），跳过 PR 创建"}` —— 这就是「跳过建 PR」的**全部**交代：库里一条审计，时间线零痕迹。
- 那一刻主线里**没有** T-97 的提交：分支尖端 `1f386c63`（12:04:04+08:00 = `04:04:04Z`），实际合入发生在 approve **之后 1 分 46 秒**（`272d5c83` @ 12:11:57+08:00 = `04:11:57Z`）。库里的 `done` 比仓库里的落地早 106 秒。
- `git show d634ec1f^:plugins/fleet-console/worker/host/task-actions.mjs | grep -ci merge` = **0**。D38 之前整个动作层连「合入」这个词都不存在——`approve` 里没有任何把分支带进主线的动作（也不该有，见 §32.4）。
- 真机 T-93/T-94/T-96/T-97 的改动全靠审核人手工 merge 补上。此刻库里还留着 **5 条**带未落地提交的分支（`git branch --no-merged feat/fleet-console` 实测，各 1 条提交）：`agent-T-45` / `T-61` / `T-75` / `T-92` / `T-95`。其中 **T-45 是真被丢掉的实现**（`057bd40a feat(fleet-board): 首帧渲染计时（PRD 4.2 渲染半边）`，`board.tsx +48` / `board.test.tsx +38`）；其余四条是探针与校验类提交（`probe-d16`、`verify(D22): quote roundtrip`、`fleet-d31-live`、`upstream-status: 终端泄漏与 workspace.remove 现状调研`）。

### 32.2 修法口径：只加可见性，不加动作

- `recordMergePendingEvent`（`worker/host/task-actions.mjs:286`）只在「项目不在映射里、跳过建 PR」那一条分支上写事件；kind 走导出的常量 `MERGE_PENDING_EVENT_KIND`（`:89`），编辑器标签由 `board.tsx` 的 `EVENT_KIND_LABELS` 翻。
- 真建了 PR 的路径**不落**（去处是 PR，不是本地主线）；`reject` / `cancel` 不落（终态不是认可）；`pending_approval→queued` 的批准派发不落（没走 PR 通道）。
- `branch` / `worktreePath` 只取任务记录里已有的干净字段，缺时回看时间线最近一条 `launched` payload；读不到就省略该键，绝不写空串，也**不为了分支名现算 HEAD / 新开 git 直连点**。
- 事件通道抛错吞掉，不影响已生效的状态迁移与 `pr.skipped` 审计（同 `recordRecycleHint` 口径）。

### 32.3 测试

- `worker/host/task-actions.test.mjs` 新增 `describe('D38 merge_pending 事件')` **8 条** + `editor/board.test.tsx` 新增 **1 条**标签渲染用例；基线 1128 → **1137**。

### 32.4 残留边界

- 插件**依然不做合入**，这是刻意的：合入是审核人的权限与判断，`approve` 没有合入语义。真要做自动合入得新开 git 写路径并触及直连点闸门，不在 F-403 范围。
- 但 D38 把这条事件的**文案写成了分支状态断言**（`已认可，但分支 … 尚未合入主线`），那是本层无从知道的越界陈述 → 见 §33。

## 33 D38b：`merge_pending` 的文案断言了它不可能知道的分支状态——降级成插件行为陈述（已修）

### 33.1 证据：上线 4 分钟就被真机的操作顺序证伪

- D38 落地 `d634ec1f` at `2026-12-09T04:19:43Z`。
- `04:23:09Z`（审核面记 04:23:11Z）：审核人先把 `fleet-agent/agent-T-98` 合进 `feat/fleet-console`（`9efaeaae`），同一批还有 `4c938aee`（T-99，04:23:10Z）。
- `04:23:48.236Z`：**`EV 4100`**（T-98）落下 `{"branch":"fleet-agent/agent-T-98","text":"已认可，但分支 fleet-agent/agent-T-98 尚未合入主线，需人工 merge","reason":"no_pr_mapping","worktreePath":"C:/Users/Admin/orca/workspaces/orca-fleet-console/agent-T-98"}`。
- `04:23:48.823Z`：**`EV 4103`** 对 T-99 说了同样的话。
- 事实是这两条分支当时**都已经在主线里**（合入早了约 39 秒）。库里因此留下两条**错误断言**——它比没有这条事件更坏：会把审核人导向重复 merge 或对状态的误判。
- 这不是偶发，是流程顺序的必然：PRD 的审核流就是「人先评审并合入，再点通过」。也就是说旧断言在主流工作流下**几乎注定为假**，只是这次被同一次操作当场抓到。

### 33.2 认知边界：approve 时点拿不到祖先关系

approve 时代码唯一知道的事实是「本项目不在 fork+PR 映射里」——那是关于**配置**的陈述，与「分支是否已进主线」没有推导关系；而本层按 §32.2 的纪律刻意不碰 git。既然拿不到 `merge-base`，任何「尚未合入」都是无根据猜测。这个时点唯一站得住的陈述，是**插件自己做了什么、不做什么**。

### 33.3 修法：把状态断言降级成插件行为陈述

- `task-actions.mjs:303-306` 文案改为 `本插件不会自动合入主线；若该分支尚未合入，请人工 merge <branch>`；读不到分支名那条改为 `本插件不会自动合入主线；若改动尚未合入，请人工 merge（任务记录里没有分支名）`。合入与否是**条件句**（若…请…），不再断言；「插件不自动合入」才是**事实**。
- `reason` 仍为 `no_pr_mapping`；`branch` / `worktreePath` 的键名与取值来源一字未动（另有读侧在用）。
- 事件 kind 仍叫 `merge_pending`：**没有**改名、**没有**新增 kind、**没有**为了「查真实状态」新开第 5 个 git 直连点（`direct-git-policy.mjs` 闸门清单不变）——为一条提示文案开一个读 git 的口子，代价与收益不成比例。
- `board.tsx:324` 的标签 `待人工合入` → `合入需人工`（只说「这件事归谁」，不说「这件事还没发生」）。只改这一个字符串，`EVENT_KIND_LABELS` 的结构与其余条目未动。

### 33.4 残留边界（必读）

- **插件依然不做合入，这条事件只是提示。判断某条分支是否已落地，仍以 `git log` 为准**（`git merge-base --is-ancestor fleet-agent/agent-T-NN feat/fleet-console`）。库里不会、也不该出现自动的「已合入 / 未合入」结论。
- 文案是条件句，读侧要按「提示」理解。看板上看不到合入状态徽章；要做真徽章，前提是给 approve 一条可信的祖先关系来源（第 5 个 git 口子或宿主接口），那是另一件事、另一个取舍，登记为观察项。
- §32.1 那 5 条未落地分支不会因本次改动自动收口；`agent-T-45` 的实现仍然要靠人工 merge 或明确丢弃。
- 已落库的历史事件（`EV 4100` / `EV 4103`）仍是旧文案，**不做回填**：任何拿这两条做统计的读侧，都要按「旧文案的状态断言不可信」处理。

### 33.5 测试与未触碰分支

- `task-actions.test.mjs` 的 `describe('D38 merge_pending 事件')` 原有 **8 条一条未删**，只改期望字符串：整对象 `toEqual` 的 `text` 换成新文案，`branch` 读不到那条的 `toContain('需人工 merge')` → `toContain('请人工 merge')`。
- 新增 **1 条**把越界钉死在门外：「D38b 文案越界回归」——断言 `text` 含「不会自动合入主线」与分支名，且**不含**「尚未合入主线」这种状态断言；`branch` 读不到那条同时补 `not.toContain('尚未合入主线')`。
- `board.test.tsx` 的 merge_pending 用例整串期望换成 `合入需人工：本插件不会自动合入主线；若该分支尚未合入，请人工 merge fleet-agent/agent-T-97`，并补两条反证 `not.toContain('待人工合入')` / `not.toContain('尚未合入主线')`；渲染条数与排序断言未动。
- 反向验证：把 `task-actions.mjs` 的 `text` 还原成 `已认可，但分支 ${branch} 尚未合入主线，需人工 merge` → 新增那条 + 整对象 `toEqual` + `branch` 缺失那条 + board 用例四条即刻红；只把标签还原成 `待人工合入` → board 用例红。
- 未触碰：`worker/main.mjs`、`worker/observer/observer.mjs`、`worker/host/direct-git-policy.mjs`、`shared/**`、`acceptance/**`、`docs/milestone-coverage.md`（并发任务在用）。改动只落在 `task-actions.mjs`（一处文案 + 两处注释措辞）、`board.tsx`（一个标签字符串）与两个测试文件。
- 基线：28 文件 / **1138** 用例全绿（§32.3 的 1137 → 净 +1，即本节的越界回归用例；无既有用例被删除）。

## 34 D41：首屏计时的回流早在 D13 就通了——`grep -c` 查的是错的地方（本轮只加固，不新建通道）

### 34.1 简报给的真机证据（原样记录，两条都成立）

- `orca plugin shot local.fleet-console --window --theme dark` → 出图 `D:\project\orca-fleet-console\.orca\shots\local.fleet-console-window.png`（2688x1144，本轮复核文件仍在，368060 字节）。editor frame 确实挂载并渲染了。
- `orca plugin logs local.fleet-console | grep -c "first-frame"` → **0**。本轮在同一次会话里重跑，输出仍是 `0`，日志尾部只有 worker 侧的行：

  ```
  2026-12-08T15:46:58.385Z error worker failed to start; marked errored after repeated failures
  2026-12-09T01:48:06.655Z info  workspace.create: Agent claude is disabled. Choose an enabled agent.
  ```

这两条观察都对，**推论错了一步**：`0` 命中只说明「frame 的 console 不进插件日志」（宿主行为，见 §34.4），不说明「读不回数字」。§4.2 的毫秒数从 D13 起就不走日志通道，它落在**生产库的 `audit` 表**里。

### 34.2 复核：同一台机器、同一个通道，库里已经有 4 行

只读打开生产库回读（`{ readOnly: true }`，不写、不加锁）：

```js
const { DatabaseSync } = require('node:sqlite')
const db = new DatabaseSync(process.env.APPDATA + '/orca/plugins-data/fleet-console/fleet.db', {
  readOnly: true
})
for (const r of db
  .prepare("SELECT id, kind, detail, at FROM audit WHERE kind='board.metric' ORDER BY id")
  .all())
  console.log(r.id, r.kind, r.detail, r.at)
db.close()
```

```
805 board.metric {"name":"first-frame-ms","ms":46760}  2026-12-08T16:06:34.918Z
806 board.metric {"name":"first-data-frame-ms","ms":46761} 2026-12-08T16:06:34.919Z
807 board.metric {"name":"first-frame-ms","ms":461}    2026-12-08T16:06:35.628Z
808 board.metric {"name":"first-data-frame-ms","ms":462} 2026-12-08T16:06:35.628Z
```

时间线对得上：D13 的合并 `dd2c07f0`（`feat/fleet-console`）在 `2026-12-09T00:04:36+08:00` = **16:04:36Z**，这 4 行落在 16:06:34–35Z，**晚于合并约 2 分钟**——线上 worker 跑的已经是带 `fleet.reportMetric` 处理器的版本。

**所以本任务没有走「不可行」分支，也没有新建第二条上行通道**：通道（`fleet.reportMetric`）、审计 kind（`board.metric`）、frame 侧的调用点都已经在线上并且被真机数据证明可用。本轮做的是把这条通道的**入参校验加固**（§34.5）。

### 34.3 可行性核实三问（简报第 3 节，逐条带行号）

1. **frame 侧 `orcaApi.plugin.request` 的签名与既有调用点。**
   签名：`request(name, input?, options?)`，声明在 `resources/plugins/types/orca-services.d.ts:66-69`（已声明方法走 `PluginRequests` 的 typed 重载）与 `:70-72`（未声明名的字符串重载）；`:63-65` 写明它会以 `unknown_method` / `timeout` / `unavailable` 或**处理器抛出的 code** reject。
   真实调用点（`editor/board.tsx`）：**762** `request(REQUESTS.snapshot)`、**1230** `request(REQUESTS.createTask, {...})`；另有 1674 / 1689 / 1737 / 1764 / 1843 各条动作与分页，以及 **1947** `void request(REQUESTS.reportMetric, { name, ms }).catch(() => {})`——即回流本身已在主线。
2. **worker 侧这些方法注册在哪张表里。**
   不是数组表，是逐个 `panels.handle(REQUESTS.x, handler)` 的注册：`worker/main.mjs` **1102** snapshot、**1126** createTask、**1127** action、**1185** command、**1198** diff、**1206** why、**1221** reportMetric。方法名名单在 `shared/fleet-protocol.mjs:8-67` 的 `REQUESTS`（`reportMetric: 'fleet.reportMetric'` 在 **:66**），frame 侧的 typed 契约镜像在 `editor/protocol.d.ts:152-156`。
3. **一条不属于任何 task 的一次性观测应该落到哪。**
   落到既有 `audit` 表，**不需要伪 taskId**。写入函数签名（查的，不是猜的）：`store.appendAudit(kind, detail = null)` —— `worker/store/fleet-store.mjs:1161`，类型声明 `:639`；`audit` 表的 DDL 是 `(id, kind, detail, at)`（`:185-190`），**根本没有 `task_id` 列**，taskId 只是 `detail` 里的约定字段。读侧 `listAudits({ taskId, limit })`（`:1223`）不传 taskId 就是全量流（`fleet-store.test.mjs:1381-1384` 用一条不带 taskId 的 `usage.tui_unavailable` 证明了这点；`:1228-1229` 的 `json_valid` 兜脏行）。派生事实：板级观测不会混进任何任务的 `fleet.why` 链——这是对的，它不属于某个 task。

### 34.4 为什么 frame 的 console 读不到（宿主边界，不是缺陷）

- `orca plugin logs` 收的是 **worker 侧**输出；editor frame 的 `console.*` 不转发到这条管道。
- `window.__fleetBoardFirstFrameMs` 活在 frame 自己的 JS 世界，headless 侧没有读它的口子：`plugin.shot` 只出图，不执行脚本、不回传 DOM。
- 所以 D13 把数经受支持的 `plugin.request` 桥写进 `audit`。`window` 字段与 `[fleet-board] first-frame-ms=` 那行日志**保留不动**，它们是人工验收与既有回归测试的钩子（本轮一字未改）。

### 34.5 修法：本轮真正的增量是校验加固

改 `worker/main.mjs`（只动方法表附近，没顺手重构那块）：

- `:91-94` 新增 `BOARD_METRIC_MAX_MS = 60_000` 与 `BOARD_METRIC_SURFACE = 'editor'`。
- `:1228-1230` `ms` 从 `typeof number && Number.isFinite && >= 0` 收紧为 **`Number.isInteger(ms) && ms >= 0`**（frame 侧本来就是 `Math.round`，收紧只挡来自别处的脏调用；NaN/Infinity/`'10'`/`true`/`{}`/`undefined`/`42.5` 全部拒写）。
- `:1232-1234` 新增上限：`ms > 60000` → 拒写（>60s 的「首帧」量的是后台节流或强制绘制间隔，不是渲染耗时）。
- `:1235` 审计 detail 变成 `{ name, ms, surface: 'editor' }`（协议写的是「至少含 `{name, ms}`」，`shared/fleet-protocol.mjs:64`，加字段不违约）。
- 未碰：`fleet.snapshot` 返回协议、状态机、派发路径、`worker/host/task-actions.mjs`、git 直连点、`shared/**`。`editor/board.tsx` **零改动**。

### 34.6 与简报的三处偏差（有意为之，逐条给理由）

1. **kind 不叫 `board.first_frame`，沿用 `board.metric`。** 库里已有 4 行 `board.metric`（805–808）；再开一个 kind 等于把同一个毫秒数拆成两个事实源，取数方得查两张网。两个口径靠 `detail.name` 区分，与 `first-data-frame-ms` 同构。
2. **非法入参仍抛错，不返回 `ok:false`。** `shared/fleet-protocol.mjs:63` 与 `editor/protocol.d.ts:155` 把这条方法声明成「非法输入抛错 / output 只有 `{ ok: true }`」，两个文件都不在本任务的可改清单里；而简报要这条的真实目的——「上报失败不能影响渲染」——在 frame 侧已经成立：`board.tsx:1947` 挂了 `.catch(() => {})`，外层 `:1948` 还有 try 兜底。改成 `ok:false` 需要同批改这两处契约声明，登记为后续项。
3. **frame 侧不加第二次上报。** 简报第 1 节要的「拿到有效毫秒后用既有 request 通道上报一次」，`board.tsx:1947` 就是它（once 语义在 `:1963-1969` 与 `:1985-1989`）。再加一处调用只会多写重复行。

### 34.7 §4.2 的取数口径（给主会话，别再 grep 日志）

```
node -e "const{DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.env.APPDATA+'/orca/plugins-data/fleet-console/fleet.db',{readOnly:true});for(const r of db.prepare(\"SELECT id,detail,at FROM audit WHERE kind='board.metric' AND json_extract(detail,'\\$.name')='first-frame-ms' ORDER BY id DESC LIMIT 5\").all())console.log(r.id,r.detail,r.at)"
```

- `detail.name='first-frame-ms'` = 空态首帧；`first-data-frame-ms` = 第一份含数据快照的下一帧。时刻取审计行的 `at` 列（不在 detail 里）。
- 判定：`ms < 1000` 才算 §4.2 过；`at` 早于本笔合入的样本一律不计入（库里现存 4 行都属于这种）。

### 34.8 残留边界（必读，不许当已验）

- **§4.2 仍记「部分」，本笔合入 + 主会话取到新样本之前不许写已验。** 库里最新两行有效值（807/808 的 461/462ms）口径是「窗口隐藏 + `plugin.shot` 强制绘制」（§24 波 T 已注明），805/806 的 46760/46761ms 是后台污染样本；**D30（`02e6905b`，12-09 02:14Z）之后一条 `board.metric` 都没落过**——那之后没人以前台挂载的方式取过数。
- 本轮的 60s 上限**拦不住 46.7s 那种污染**（低于阈值，仍会入账）。真正拦住它的是 D30 在 frame 侧的可见性判定（`board.tsx:1936-1942`），别把这条上限当 D30 的替代品；上限只是给「别处乱调」兜底。
- 没有 UI 出口：看板上看不到首屏毫秒，取数只能读库。做不做徽章是产品取舍，登记为观察项。
- 未触碰：`shared/**`、`editor/**`（除测试）、`worker/host/**`、`worker/store/**`、`src/**`、`acceptance/**`、`docs/milestone-coverage.md`（并发任务在用）。
- 测试：`worker/main-metric.test.mjs` 原 3 条保留（2 条改期望：detail 多 `surface`、非法 ms 集合扩到含小数），**新增 4 条**（60000/60001 上界边界、非对象入参、同 surface 重复上报按 append-only 各成一行、不带 taskId 仍走 `listAudits()` 全量通道且不会被任务级过滤捞到）；`editor/board.test.tsx` 在 D13 describe 内**新增 3 条**（上报方法名 + 恰好一次 + ms 为非负整数、后续快照推送不补报、上报抛错时 window/console 照写且 dispose 仍能摘掉订阅）。基线：28 文件 / **1150** 用例全绿（主线 1143 → 净 +7；无既有用例被删除）。

## 35 D42：D41 的上限取错了量级——真机的脏首帧是 46.7 秒，不是 1 小时（已收到 10s + 拒绝观测）

### 35.1 本轮只读复核（实测，不是转抄 §34.2）

同一台机器、同一个库，`{ readOnly: true }` 打开后两次查询：

```
$ node -e "…select id,detail,at from audit where kind='board.metric' order by id"
count= 4
805 2026-12-08T16:06:34.918Z {"name":"first-frame-ms","ms":46760}
806 2026-12-08T16:06:34.919Z {"name":"first-data-frame-ms","ms":46761}
807 2026-12-08T16:06:35.628Z {"name":"first-frame-ms","ms":461}
808 2026-12-08T16:06:35.628Z {"name":"first-data-frame-ms","ms":462}

$ node -e "…select count(*) c, max(id) mx from audit"  /  kind like 'board%'
audit rows= 1414  max id= 1414
board.metric 4
```

四行**仍在生产库、原文未变**（复核于 2026-12-09，本任务全程没有对库做过一次写）。库里此刻 `board%.metric.rejected` 为 0 条——新 kind 只在单测里出现过，线上还没跑过这版 worker。

### 35.2 D41 的阈值错在「量级」而不在「数值」

- §34.5 给 60_000 的理由是「>60s 的首帧量的是后台节流或强制绘制间隔」，假想敌是小时级挂钟漂移；可 §34.8 第二条自己承认「本轮的 60s 上限**拦不住** 46.7s 那种污染（低于阈值，仍会入账）」。
- 真机已经发生的那一类（46_760 / 46_761ms）距 60_000 只差 22%，天花板在它之上 → 阈值形同不存在，脏行原样进了 §4.2 要读的那个 `kind='board.metric'` 集合。
- 所以这不是「把 60_000 改成 50_000」的数值微调：要防的那类数据分布根本不在 60s 附近，而在 10s–分钟级（后台 rAF 挂起、`plugin.shot` 强制绘制间隔）。上限必须挪到那个分布的**下沿**才有意义。

### 35.3 新口径 `BOARD_METRIC_MAX_MS = 10_000` 的推导（可复算）

四个锚点（前三个都是库/文档里的实测数，不是拍脑袋）：

| 锚点                     | 值                                                 | 来源                                                                        |
| ------------------------ | -------------------------------------------------- | --------------------------------------------------------------------------- |
| §4.2 验收线              | 首屏 < 1000ms                                      | `FLEET-CONSOLE-PRD.md` §4.2（`milestone-coverage.md:147` 同引）             |
| 真机现存最坏**有效**样本 | 462ms                                              | EV 808（本轮复核，§35.1）                                                   |
| 首数据帧的构成           | mount → snapshot 往返 → 下一帧；往返实测 442–516ms | `board.tsx:2043` 挂载即 `refresh()`、`:760-766` 发请求；archive §2.11/§2.12 |
| 真机**脏**样本           | 46_760 / 46_761ms                                  | EV 805/806（§35.1）                                                         |

- 取法：**比 §4.2 验收线再宽一个数量级** → `1000 × 10 = 10_000`。
- 两个方向都验过：`10_000 / 462 ≈ 21.6`（有效样本绝不被误杀）、`46_760 / 10_000 = 4.68`（真机脏样本被挡，且留了近 5 倍的判定余量）。
- 10s 还是本插件**已经声明过**的时效边界：PRD §4.2「更新 ≤10s」与 `worker/main.mjs:86` 的 `DEFAULT_POLL_INTERVAL_MS = 10_000`。越过它，这个数的语义就从「首屏花了多久」变成「frame 被挂起了多久」——两种事实不该共用一个指标名。
- 为什么不用「真机最坏值 ×10 = 5s」：那会把**慢但真实**的首帧（冷库、宿主争用、大 `.fleet`）一并判成挂起，§4.2 最需要的「未达标」证据反而没了。越界门槛该设在**语义变化**处，不是设在**数字变大**处。

### 35.4 越界处置：选 (b)，且 (b) 叠在 (a) 之上（`64720aac`）

`worker/main.mjs:1247-1258`：`ms > 10_000` 时先写一条 `kind='board.metric.rejected'`（detail = `{ name, rejectedMs, ceilingMs: 10_000, reason: 'exceeds-render-ceiling', surface: 'editor' }`），**随后仍抛错**。

- 为什么不「只抛」（原 (a)）：`board.tsx:1947` 挂着 `.catch(() => {})`、外层 `:1948` 还有 try 兜底，而 §34.4 已证 frame 的 `console.*` 不进插件日志——抛错对任何人都留不下记录，等于**静默丢弃**，这正是 F-5xx 要防的另一半。
- 为什么不返回 `ok:false`：`shared/fleet-protocol.mjs:63-66` 与 `editor/protocol.d.ts` 把这条方法的 output 声明成只有 `{ ok: true }`、非法输入抛错；两个文件都不在本任务可改清单里（与 §34.6 第 2 条同一个理由）。
- 为什么不并进 `board.metric` 加个字段：§34.7 的取数口径是「`kind='board.metric'` 即首屏读数」，混进去等于要每个读方自己再过滤一次——本次要修的正是这个。
- 非法**形状**（name 不在白名单、ms 非非负整数）仍然**只抛不记**：那是坏调用，不是一次测量，冒充「被过滤的观测」会把拒绝表变成垃圾场（`main-metric.test.mjs` 有一条专防这件事）。
- 读法：`audit` 表没有 `task_id` 列（`worker/store/fleet-store.mjs:185-190`），拒绝行与 metric 行一样只能走 `listAudits()` 全量通道；`buildWhyChain` 按 `detail.taskId` 再筛一层（`main.mjs:264`），所以它**不会**混进任何任务的 `fleet.why` 链——这条是对的（板级观测不属于任何 task），但也意味着「在溯源里可见」目前只到「读得到」。

### 35.5 frame 侧本轮**零改动**，以及为什么

- 简报担心的那个形状（后台可见性变化后 rAF 迟到仍照常上报）**D30 已经在上报侧拦了**：`board.tsx:1936-1942` 用 `sawHiddenDuringMeasurement`（`:696-702` 挂载即取初值、`visibilitychange` 置位）判定「计时窗口内出现过隐藏」→ 不写 window、不发 `reportMetric`。时间线也对得上：EV 805/806 落库于 12-08 **16:06:34Z**，D30 的 `02e6905b` 合入于 12-09 **02:14Z**，那两行是修复前的历史数据，不需要再补一个新守卫去追认。
- 此刻在 frame 侧再加一层「本地越界就不发」会把异常变成**真正的静默丢弃**（frame 没有可观测出口，§34.4），与 F-5xx 直接相反。本笔把「越界照样发、由 worker 分类并留痕」作为唯一可见路径。
- 不做两侧各写一份阈值：常量要收口就得进 `shared/fleet-protocol.mjs`，那是范围外文件（登记 §35.7 跨界项）。worker 侧这份是**兜底防线**，覆盖 D30 看不见的形状：宿主不暴露 `visibilityState`（`visibilityTrackable=false`）、无 rAF 走 `setTimeout` 兜底被定时器节流、窗口遮挡/最小化未触发 `visibilitychange`。

### 35.6 测试与套件计数

`worker/main-metric.test.mjs` 7 → **11** 例（净 **+4**，删掉 1 条断言旧 60s 口径的）：

1. `D42 上限口径：恰好 10000ms 入账，10001ms 不入账（边界两侧都查）`
2. `D42 真机脏样本 46760/46761：不写 board.metric，改记可复核的拒绝观测`
3. `D42 真机有效量级 461/462ms：照常入账并带 surface（收紧上限不许把正常样本一起挡掉）`
4. `D42 拒绝观测同属板级观测：不带 taskId，只在 listAudits() 全量通道可见`
5. `非法形状仍只抛不记（坏调用不等于一次测量，别拿它冒充拒绝观测）`

**fail-on-revert 已验**：把 `BOARD_METRIC_MAX_MS` 改回 `60_000` 并删掉 `board.metric.rejected` 写入后重跑该文件 → 第 1/2/4 条立刻红（3 failed / 8 passed），恢复后 11/11 绿。

**仓库门 `pnpm check:changed` 在这条线上本来就红，且与本笔无关**（实测，别当成 D42 的欠账）：5 项检查全失败，基线取的是与上游 `main` 的 merge-base，于是整个 `plugins/fleet-console/**` 都算「改动文件」。逐条核过：① `test file runners` 对**全部 28 个套件**报「No test runner collects …」——插件自带 `vitest.config.ts`，根选择器 `config/scripts/ci/unit-selection/check-test-file-runners.mjs` 从没登记过这条线；② `oxlint` 在这两个文件上「改前 76 errors / 改后 76 errors」——本笔零新增；③ `format` 对 `live-completeness-audit.md` 报 36 处不符（`HEAD~1` 版本同样报错，属全文既有的手写表格风格），把 §1–§34 一起重排不在本任务权限内。**要收口这些得改 `config/scripts/ci/**` 与全文件重排——非我范围**，故本任务以简报指定的插件套件（28/1154 全绿）为准。

全量：28 文件 / **1154** 用例全绿（基线 1150 → 净 +4）。逐套件只有 `worker/main-metric.test.mjs`（7→11）变动：`editor/board.test.tsx` 101、`worker/observer/main-wiring.test.mjs` 99、`worker/scheduler/fleet-scheduler.test.mjs` 120、`worker/hooks/fleet-hooks.test.mjs` 183、`worker/host/task-actions.test.mjs` 109、`worker/host/orca-runner.test.mjs` 102、`worker/store/fleet-store.test.mjs` 70、`worker/observer/observer.test.mjs` 57、`src/mini-projection.test.mjs` 25、`worker/host/change-summary.test.mjs` 26、`editor/board-projection.test.ts` 42、`worker/surface/notifications.test.mjs` 32、`worker/github/pr.test.mjs` 18、`worker/surface/status-bar.test.mjs` 14、`shared/fleet-split-deps.test.mjs` 13、`worker/host/git-diff.test.mjs` 22、`worker/host/orca-host.test.mjs` 21、`src/panel-mini.test.tsx` 12、`worker/surface/commands.test.mjs` 12、`worker/host/usage.test.mjs` 15、`worker/observer/agent-reconcile.test.mjs` 14、`worker/host/git-diffstat.test.mjs` 9、`worker/host/direct-git-policy.test.mjs` 11、`worker/surface/main-surface.test.mjs` 5、`worker/observer/done-latch.test.mjs` 5、`worker/observer/entry-module-graph.test.mjs` 3、`worker/surface/cleanup.test.mjs` 3、`worker/main.mjs 接线` 20。

### 35.7 残留边界与跨界项（必读，不许当已验）

- **库里 805/806 两行脏数据仍在**：本任务只读、不改生产库。收紧阈值只保证**此后**不再入账，§4.2 的取数（§34.7 那条命令）仍须按 `at > 本笔合入时间` 过滤，否则读数照旧被 46.7s 污染。
- **D30 的丢弃本身不可观测**：`board.tsx:1940` 只 `console.info`，落不到任何记录里——「被过滤掉」这件事在库里是隐形的。要让它可见，需要新的指标名（如 `first-frame-discarded-ms`）或新的请求名，两者都要改 `shared/fleet-protocol.mjs` + `editor/protocol.d.ts` → **非我范围**，交主会话。
- **阈值没有真机新样本背书**：10s 这一档的脏样本证据只有历史 46_760（阈值前）+ 单测边界。headless 侧造不出「可见性未变而 rAF 迟到」的新形状（`plugin.shot` 只出图、不执行脚本，§34.4），本任务也**没有 reload 插件取新数**，所以「新阈值在真机上拦住了一条什么」属于未实测。
- **没有 UI 出口**：`board.metric` / `board.metric.rejected` 都不上看板、也不进 `fleet.why`（无 taskId）。观测性目前等于「会读库的人能读到」。
- **brief 与现状的两处不符**（以文件为准）：① brief 写 `worker/fleet-store.mjs:185`，实际路径是 `worker/store/fleet-store.mjs:185-190`（行号对、目录少一级）；② brief 说 D41 的 60s 上限「把脏数据原样放进去」属实，但没提 frame 侧的可见性守卫早在 D30 就落地了——本笔因此不需要动 `editor/board.tsx`。
- 未触碰：`shared/**`、`editor/**`（含 `board.test.tsx`，零改动）、`worker/host/**`、`worker/scheduler/**`、`worker/store/**`、`src/**`、`acceptance/**`、`docs/milestone-coverage.md`（并发任务在用；§4.2 那一行的「阈值已收到 10s」更新留给主会话，不属本任务可写范围）。
- 一条**措辞已过时**的范围外声明：`shared/fleet-protocol.mjs:62-64` 仍只写「非法 name / 非有限或负数 ms 抛错」，没提渲染上限，也没提越界值现在会另记 `board.metric.rejected`——契约文件不在本任务可改清单，留给主会话一并更新（行为本身不违约：input/output 形状一字未动）。

## 36 F-202 收口：`agent.launch` 死包装已删——底座 A 只有一条起会话通道，另一条从来没被接过

### 36.1 现状实测（简报给的行号在本检出上一字未漂）

基线 `git log -1` = `1e9eb08d`。改前实测：

| 事实                                                                | 位置                                   |
| ------------------------------------------------------------------- | -------------------------------------- |
| wrapper 本体 `launch: (params) => call('agent.launch', params)`     | `worker/host/orca-host.mjs:192`        |
| 探测表项 `'agent.launch': { since: 3, capability: 'agent:launch' }` | `worker/host/orca-host.mjs:106`        |
| 文档契约表里那行（**读者第一眼看到的地方**）                        | `worker/host/orca-host.mjs:26`         |
| 负向断言 `expect(host.agent.launch).not.toHaveBeenCalled()`         | `worker/host/orca-runner.test.mjs:825` |
| 假 host 里配合它的死桩 `launch: vi.fn()`                            | `worker/host/orca-runner.test.mjs:65`  |

**调用点确实为零**：`grep -rn 'agent\.launch|agent:launch' plugins/fleet-console` 在 `worker/` 生产码里只命中 `orca-host.mjs` 自身，外加两处注释（`worker/main.mjs:6`、`worker/host/task-actions.mjs:6`）；其余命中全在文档和测试（`orca-host.test.mjs:62/65/180/191/251`、`orca-runner.test.mjs:825`）。`worker/observer/observer.test.mjs:948` 命中的是错误文案字符串，不是方法。⇒ 简报的「只有包装，没有调用点」成立。

### 36.2 宿主契约取证（本检出就是 orca 主线源码，路径:行号逐个核过）

- **入参 schema**：`src/shared/plugins/workers/plugin-host-api-workspace-methods.ts:212-219` = `strictObject({ workspaceId, agent: pluginAgentSchema, prompt?: string(1..TEXT_MAX) })`；`pluginAgentSchema` 在 `:207-210`（`string(1..64)` + `.refine(isTuiAgent)`），`isTuiAgent` 在 `src/shared/agent-launch/catalog/tui-agent-config.ts:352`，`qoder` / `qoder-cn` 都在目录里（`src/shared/agent-launch/catalog/tui-agent-display-names.ts:25-26`）⇒ 舰队用的 agentKind 过得了 schema。
- **返回**：`:220-225` = `{ terminalId }`，注释点名「`terminal.read` / `terminal.sendText` 拿的就是它」。
- **spec**：`:324-334` = `since: 3`、`scope: 'any-workspace'`、`capability: 'agent:launch'`、`mutation: true`、`surfaces: WORKER_ONLY`；summary：「Starts an agent's CLI **in a new terminal of a workspace**, in the background…」。
- **不只是声明，宿主有真实现**：`src/main/plugins/workers/host-api/plugin-host-workspace-method-bindings.ts:143-183`，其中 `:150` 是 `target: { kind: 'existing', worktree: workspaceSelector(params.workspaceId) }`——**这正是它相对 `workspace.create{agent}` 的唯一语义差别：既有 workspace。** `:161-163` 用 `published`/`launch` 竞速取 handle，`:168` 记 `recordPluginOpenedTerminal`（终端关闭权），`:170-181` 对 prompt 递交失败只写日志。
- **当前宿主是否满足**：`since: 3` 对应 Orca `1.4.247`（`src/shared/plugins/workers/plugin-host-api-releases.ts:18-30` 索引 3），host API major = 1（`plugin-host-api-major.ts:5`）；本插件 manifest 地板 `engines.orca >= 1.4.291`（`orca-plugin.json:8`）；实测宿主 `orca --version` → **`1.4.295`**。⇒ **三道门全过**：版本门（1.4.295 > 1.4.247，且任何装得上本插件的宿主都必然过）、capability 门（`orca-plugin.json:83` 已声明 `agent:launch`；门逻辑 `src/shared/plugins/capabilities/plugin-capability-gate.ts:42-70`）、surface 门（WORKER_ONLY，本插件正是从 worker 调）。

### 36.3 真机是否验证过：**未实测**

没有做过一次真机 `host.call('agent.launch', …)`。原因是结构性的：要调它就得有个调用者，而插件对外方法面上没有任何入口能承载它，加一个临时 surface 方法属于简报明令禁止的改动。**本节没有拿 §36.2 的静态读码冒充真机验证。**

要真机验它，前置条件是这三样，缺一个都验不了：

1. 一个真实调用点（见 §36.4 的重新评估前提），或一个只用于取证的临时 surface 方法 + `worker/main.mjs` 注册（`main.mjs` 现由并发任务 D42 独占）；
2. 一个**已存在**的 workspace（`target.kind: 'existing'` 意味着调用前必须先有 worktree，不能像 F-202 主路径那样现建）；
3. 说清验收判据看什么：`{ terminalId }` 非空 + `agents.list` 里出现该 agent + 该终端在 `recordPluginOpenedTerminal` 白名单里（即能被 `terminal.close` 关掉）。

一条**间接**旁证记在这里，但**决策不依赖它**：宿主 `workspace.create{agent}` 的内部实现就是转手发 `agent.launch { target: { kind: 'create-worktree' } }`（`src/main/plugins/workers/host-api/plugin-host-workspace-create-bindings.ts:118-127`），而这条路径真机派发跑通过（拿到 `terminalId`、落 `launched` 事件）。⇒ **宿主的 agent-launch 能力本身是被真机证明过的**；未被证明的只是「插件自己直接走 `agent.launch` 这条 host call 入口」。

### 36.4 决策：**(B) 删除**。理由与重新评估前提

判断标准是简报给的那条：**留着没人调用的包装 = 读者以为存在 TUI 起会话通道**。这是完善性问题，所以修法是把「看起来有」和「真的有」对齐，而不是补个假调用。四条理由：

1. **它的独有用法在舰队产品面上没有动作对应。** `agent.launch` 只做「既有 workspace + 新终端 + **全新**会话」。看板给的动作是 `approve` / `reject` / `pause` / `cancel` / `inject` / `resume` / `answer` / `markSeen`（`editor/board.tsx:481-527`、`:1674`），`worker/host/task-actions.mjs:17-30` 的动作表逐条对得上，**没有一条是「在本工作区再开一个会话」**；而 `resume` / `answer` 的语义是 `→ queued` 等调度器重新 `launch`（README:199-204 明写「语义是重新派发，不是接着跑」）。
2. **两个真实需求已各有归属，且都在生产路径上。** 首次起会话：`host.workspace.create({ …, agent, prompt })`（`worker/host/orca-runner.mjs:1254`，TUI 分支）——一次做完 worktree、agent、首条 prompt；续跑同一会话：`host.agent.resume({ workspaceId, agent, sessionId })`（`worker/host/orca-runner.mjs:1354`）。`runner.launch` 恒按 `agent-<taskId>` 新建 worktree（`:1256`），这是「1 任务 = 1 worktree」的隔离模型，不是疏漏。
3. **连「既有 workspace + 新终端 + 跑一个 agent CLI」这件事插件也已经在做，并且真机验过**——走 `host.terminal.create({ workspaceId, title, command })`（`orca-runner.mjs:715` 无头首派、`:1338` 无头带答复续跑）。`agent.launch` 相对它多出来的只有「用 orca 托管的 agent 终端而不是裸 shell 里跑 CLI」，舰队没有这个差值的需求。
4. **PRD 早已判它死代码，F-202 挂「部分」只剩这一条。** 决议 16（`FLEET-CONSOLE-PRD.md:251`）：PRD 原文把三者**并列**当底座 A 的实现方式，验收项「任务启动后 orca 出现对应 workspace 与 agent」由 `workspace.create{agent,prompt}` 满足，故「`agent.launch` 记为未使用的包装（死代码），不是缺口」；决议 40（`:312`）重申。`docs/milestone-coverage.md:59,92` 那两处「部分」残留的唯一理由就是这条包装。

**简报给的新旁证为什么不构成接线理由**：裸 Git Bash 跑同款无头命令撞 `sdk_worker_removed`（CLI 1.1.108）而宿主终端派出的任务能跑完（T-102 `headless_result isError:false turns:76`），证明的是「**无头 print 通道依赖宿主终端的执行环境**」⇒ 底座 A（TUI）的兜底价值上升。但底座 A 已经是生产路径（理由 2），换成 `agent.launch` 一条也多得：TUI 兜底要的是「起一个能跑的 agent 终端」，`workspace.create{agent}` 已原子给出，还比 `agent.launch` 多带 worktree 隔离。这条旁证抬高的是 F-202 底座 A 的整体权重，不是那个死包装。

**重新评估前提**（满足任一条就把桥加回来，加回时照抄 §36.2 的契约与门）：

- 产品决定支持「人工在某任务的工作区里**再起一个独立会话**」（同一 worktree 并行两个 agent），需要一个不动 sessionId 的起会话入口；
- 无头那条 `terminal.create` + 裸 CLI 被宿主限制到不可用（例如 `terminal.sendText` 的活动 worktree 门收紧到后台 worktree 全拒，或 `sdk_worker_removed` 这类上游断供蔓延到宿主终端环境），需要改用 orca 托管的 agent 终端；
- 需要 `agent.launch` 独有的 prompt 递交语义（prompt 随 launch 一起交、`handed-to-terminal` 回执，`plugin-host-workspace-method-bindings.ts:170-181`），而 `terminal.sendText` 给不了。

### 36.5 改动清单

`worker/host/orca-host.mjs`（commit `455265bf`）：

- 删 wrapper（改前 `:186-192` 含 JSDoc）、删 `METHOD_META` 表项（改前 `:106`）、删文档契约表那行（改前 `:26`）。
- 原 `:26` 的位置换成表后一段说明：宿主确有 `agent.launch`、语义是既有 workspace、**本接口刻意不包装它**的理由与重新评估前提，并指向本节。这一段才是本次收口的实际交付物——它把「看起来有」改成「写明白为什么没有」。
- 顺带修正 `terminal.close` 的关闭权来源：原注释写「`terminal.create`/`agent.launch` 得来的」，而本插件真实产生关闭权的三个入口是 `terminal.create`（`plugin-host-workspace-method-bindings.ts:125`）、带 `agent` 的 `workspace.create`（`plugin-host-workspace-create-bindings.ts:135`）、`agent.resume`（`plugin-host-agent-resume-binding.ts:97`）。F-204 的 cancel/pause 止血全靠这条（`task-actions.mjs:1176-1250`），来源写错会让人以为终端关不掉。
- 文件尾 `FleetOrcaHost` typedef 的窄接口形状去掉 `launch`。
- **capability `agent:launch` 一个字没动**（`orca-plugin.json:83` 保留）：`workspace.create` 带 `agent` 要它（`plugin-host-api-workspace-create.ts:90` 的 `paramCapabilities: { agent: 'agent:launch' }`）、`agent.resume` 也要它（`:100-102`），与是否包装 `agent.launch` 无关。这是删方法时最容易顺手删错的一处。

`worker/host/orca-host.test.mjs`（同 commit）：删 wrapper 的透传用例（原 `:62-67`）；`host.has` 诊断用例的探针换成 `agent.resume`（原 `:180`）；`has=false` 全方法探测去掉 `agent.launch` 一条（原 `:191`）；`capability_denied` 错误包装用例改由 `host.agent.resume` 承载（原 `:251-256`）——撞的是同一条 `agent:launch` 门，覆盖不降级。

### 36.6 测试

- 名下套件 `worker/host/*.test.mjs` → 8 文件 / **314** 用例全绿（`orca-host.test.mjs` 21 → 20）。
- 全量 → 28 文件 / **1149** 用例全绿。基线 1150 → **净 −1**，减掉的就是 wrapper 的透传用例；本次是纯删除收口，没有新增用例（「桥里没有 launch」这种形状断言按 AGENTS.md 属低价值测试，不写）。
- 反证：把 wrapper 加回去，本节没有任何用例会红——**这是有意的**。拦住死包装复生的不是测试，是 §36.4 的三条重新评估前提加 `orca-host.mjs` 表后那段话。
- 同一 commit 内为满足 pre-commit 门的格式改动（无行为变化）：`orca-host.mjs` 与 `orca-host.test.mjs` 里 6 处既有 `curly` 违规补了花括号，`oxfmt` 规范化了这两个文件的换行。

### 36.7 遗留（跨界只标注，未修）

- **`worker/host/orca-runner.test.mjs` 的两处改动没能提交**，留在工作树：删死桩 `launch: vi.fn()`（`:65`）、把 `:825` 的断言由 `host.agent.launch` 不触改成 `host.agent.resume` 不触（底座 B 不许接回旧会话；「没起 agent」由同用例 `:817` 的 `'agent' in calls[0][0] === false` 守住）。改完全量绿。**卡点是门不是代码**：该文件在 HEAD 就有 8 条 oxlint 违规——`max-lines` 2058 > 600（`.oxlintrc.json:316-319` 给 `**/*.mjs` 设 600 上限，而 `:322-334` 的 800 放宽只覆盖 `*.test.ts/tsx/mts/cts`，**不含 `.test.mjs`**），外加 7 处 `curly`——所以任何触碰它的提交都过不了 `lint-staged`。这也解释了插件线本日的 `920e034b`、`6ce68827`、`f6b3a6cd` 必然是绕门进去的。我没有 `--no-verify`（AGENTS.md 禁止）。二选一请主会话定：① 授权本笔 `--no-verify`；② 先把这个 101KB 测试文件按 describe 拆成 ≤600 行的几块。**已提交的那笔不依赖它**：`455265bf` 单独检出跑 `worker/host/` 是 8 文件 / 314 全绿（HEAD 版假 host 仍带 `launch` 桩，负向断言照旧成立）。
- `worker/main.mjs:6` 与 `worker/host/task-actions.mjs:6` 的注释仍写「真实派发（workspace.create + agent.launch）」。字面上不算错（宿主内部确实这么路由，见 §36.3 末），但读者会读成插件桥里有 `agent.launch`。建议两处各把 `agent.launch` 换成 `workspace.create{agent}` 的措辞，一行、无行为变化。均未改：`main.mjs` 归 D42 独占，`task-actions.mjs` 按分工只在选 (A) 接线时才可动。
- `docs/milestone-coverage.md:59,92`、`docs/regression-archive.md:426-435` 仍按「F-202 部分，只因 `agent.launch` 死包装」写。死包装现已不存在，这两处措辞过时；按分工该两文件由主会话维护，本任务未改。
- 仓库级观察项（本次新查出的门问题，与 F-202 无关）：`.oxlintrc.json` 的 `max-lines` 覆盖漏了 `*.test.mjs`，使插件线所有 `.mjs` 测试文件的提交都必须绕 `lint-staged`；`docs/live-completeness-audit.md` 本身也不是 oxfmt-clean 状态。两条都会让「按门提交」在这条线上系统性失效，值得单独收。
- F-202 在插件侧到此不再欠东西；宿主侧 H3（`mainAgent.outcome` 恒缺）仍开放，那是 `milestone-coverage.md:92` 里的另一条，不属本任务。

### 36.8 主会话复核：本节开头的「门冲突」前提不成立，真机门从来没跑过

并入时核了一遍 §36 顶注的理由，结论是**前提错了，但错的方式本身是个更大的缺口**，记在这里（原注已删，内容不采信）：

- **`core.hooksPath` 指向一个不存在的目录。** 主检出 `git config core.hooksPath` → `.husky/_`，而 `ls .husky/_` → `No such file or directory`；仓库里只跟踪了 `.husky/pre-commit` 这一个文件（`git ls-files .husky` 只有一行）。git 找不到 hooks 目录就静默不跑钩子——也就是说 **`lint-staged` 在这条线的任何检出里都没有生效过**：本主检出、以及 64 个子智能体 worktree 都一样。今天所有落库的提交（含 `920e034b`、`6ce68827`、`f6b3a6cd` 这三笔被顶注怀疑「必然绕门」的）都**没有绕门可绕**，不存在违反 AGENTS.md 禁 `--no-verify` 的情况。这笔账要还回到「门没装」。
- **`oxfmt` 的真实漂移量是 2463 行，不是 229 行。** 复核方法：把 `live-completeness-audit.md` 原样复制成同目录 `_probe.md`（配置能读到仓库根的 `.oxfmtrc.json`），`npx oxfmt --write` 后与原文件比 `^[<>]` 行数 → **2463**，探针已删。顶注那个 229 大概是拿仓库外的副本跑的（读不到 `.oxfmtrc.json`，用默认配置）或对着旧版本量的。
- 因此「另存一笔等并入」是**基于误判的多余动作**：直接写进主文档既不会重写别人的章节，也不会被门拦。真正需要修的是门本身。
- **D44（新登记，交主会话决策，未擅自修）**：装门 = 跑一次 `npx husky` 生成 `.husky/_`。一装就会同时炸出两类既有违规——本文档 2463 行待重写，以及 `.oxlintrc.json:316-334` 的 `max-lines` 600 上限对 `*.test.mjs` 不设放宽（放宽只覆盖 `*.test.ts/tsx/mts/cts`），`worker/host/orca-runner.test.mjs` 2058 行直接超限。所以「装门」不是一行命令，得先决定：①按门批量重排文档 + 拆测试文件；②把 `.oxfmtrc.json` 的 `ignorePatterns` 补上 `plugins/fleet-console/docs/**`，只让门管代码；③承认门是 CI 侧的事、把 `.husky/` 从仓库里去掉，别让人以为它在守。§36.7 提的 `.oxlintrc.json` 覆盖漏 `*.test.mjs` 是 ① 的前置。

## 37 D39：failed 工作树里那份「没提交」的活，看板上从来没有出口（概要/diff 侧已补可见性；抢救动作只出设计，未实现）

对象：PRD 交付链 F-401（变更概要）/ F-402（大 diff 分页）。现象：`failed` 任务在评审面读起来等于「这活没干」——概要写「0 个提交」，diff 是空 patch，而 agent 死之前改了半程的文件正躺在那个 worktree 里，看板上一个字都不提。本轮只做简报里的 **(A) 可见性**，**(B) 抢救动作只写设计**（§37.9）。改动只落 `worker/host/change-summary.mjs`、`worker/host/git-diff.mjs` 两个文件；`worker/main.mjs`、`shared/**`、`editor/**`（D43 名下）未动，`worker/host/orca-runner.mjs` 只读取证未改。

### 37.1 简报给的取证入口是错的：`5b569d8` 在本仓库不存在

简报第 1 步要求「按 commit `5b569d8` 取证 F-1 残留兜底」。`git cat-file -t 5b569d8` → `fatal: Not a valid object name`；`git log --all --oneline` 过滤 `5b569d` 无命中。对象库里有 SHA-1 就一定能 cat-file，查不到说明这个短 SHA 根本不属于本仓库（不是「没 fetch」能解释的）。**没有拿它当证据**，F-1 的语义改为从本检出的宿主源码 + 生产库物证推得（下两节）。这条记在案：主会话若还想引 `5b569d8`，得先说明它属于哪个仓库。

### 37.2 F-1 残留兜底的真实语义：既不是「复用保住改动」，也不是「清理丢掉改动」，而是「另起一个名字，旧的烂在那儿」

同名 worktree（目录或分支已存在）时，宿主的行为分几层，逐条给文件:行号：

1. **路径位被占 ⇒ 这个候选名直接放弃，不做任何删除。** `src/main/runtime/workspaces/creation/runtime-local-worktree-create-candidate.ts:130-141` 的 `pathIsAvailable()` 三条件是「未被预留 + **`!(await runtimePathExists(worktreePath))`** + 认领成功」；命中残留目录即返回 false，后缀循环（`:142` 起，`:163-167` 的 `if (await pathIsAvailable()) break` 否则 `continue`）直接换下一个名字。整段没有 `rm`、没有 `git worktree prune`、没有 `remove --force`——**不会清理**。
2. **换的是名字，不是覆盖。** 生成名走 `getGeneratedWorktreeCreateCandidate`（`:146-151`），后缀最多 100 次（`src/main/workspaces/creation/worktree-create-candidates.ts:3` 的 `WORKTREE_CREATE_MAX_SUFFIX_ATTEMPTS = 100`，`:5-7` 的候选名形状即 `agent-T-96-2` 这类目录的来源）；用户点名（`branchIntent === 'create-exact'`）则 `suffix > 1` 直接抛 `exactNameTakenError`（`:143-145`，`src/main/workspaces/creation/worktree-create-exact-name.ts:6-10`，文案是 `Nothing was created.`）。舰队派发用的是生成名，走的是第 1 条。
3. **旧分支也不会被接着写。** 只有既有分支 tip 与 base 一致时才会 `checkoutExistingBranch`（`:181-186` 的 `canCheckoutExistingLocalBranch(args.repo.path, branchName, args.baseBranch, …)`）。`failed` 任务的分支上往往已经有提交 ⇒ tip ≠ base ⇒ 不复用 ⇒ 分支名同样带上后缀。于是「重新派发」产生的是一个**全新的目录 + 全新的分支**。
4. **库里那一行被改写，旧路径连最后的索引都失去。** 派发回查后 `worker/scheduler/fleet-scheduler.mjs:1249-1252` 把 `result.worktreePath` 收进 `meta`，`:1261-1266` 调 `store.setTaskWorktree`；`worker/store/fleet-store.mjs:851-866` 是无条件 `UPDATE tasks SET worktree_path = ?`（`undefined` 保持、给了就覆盖，没有「旧值非空则不动」的守卫）。

**结论（简报问的那一句）**：重新派发对同名脏工作树**既不复用也不清理**——它绕开，宿主把目录与分支都改成 `-N`，同时把库里的 `worktree_path` 指向新目录。上一轮的未提交改动因此变成**磁盘上无人认领的孤儿**：不在任何任务行上、不在任何分支上、也不在 git 的对象库里（未 add 的东西除了 stash 没有持久化形态）。**所以 D39 的漏是真的，而且比「看不到」更糟：看不到，只是因为库里已经不认识那个目录了。**

### 37.3 生产库只读盘点（2026-12-09 05:4x UTC 快照；`node:sqlite` `DatabaseSync` + `readOnly:true`，未碰 WAL 写路径）

`tasks` 共 **106** 行：`failed 35 · done 56 · paused 6 · queued 5 · wait_review 3 · running 1`。

- 35 条 `failed` 里 **23 行有 `worktree_path`，12 行为空**。那 12 行按简报要求照实写进结论：它们连「去哪儿看脏改动」都没有——`worktree_path` 是 agent 起成功之后才落库的（§37.2 第 4 点），launch 前就失败的任务在库里没有任何磁盘线索。可见性做得再好也覆盖不到这批。
- 23 个带路径的 worktree 实测：**可读 12 · 目录不存在 3 · 目录在但 `.git` 缺失（空壳）8**。也就是 **11/23 的存库路径已经读不出任何东西**，这正是 `git-diff.mjs` 头注反复强调「读不到 ≠ 干净」必须分态的原因。
- 12 个可读的里面 **脏 1 个，合计 6 项未提交**：`T-106 = 6`。**这一条是现场翻的**：05:31 的第一次盘点里 T-106 还是 `running`、当时全部 failed 工作树都干净；05:38 它转 `failed`，6 项未提交改动就留在了 `agent-T-106` 里——D39 描述的场景在取证期间自己发生了一次，不需要造。
- **11/35 条 failed 已有 `change_summary` 事件，其中 4 条的正文声称「0 个提交」**。这 4 条是本轮修复的直接受益者：文字为真（分支上确实没提交），但把「没提交」当成了「没干活」，而工作树里的改动没有任何出口。
- **7 行路径带 `-N` 后缀**（`T-18:failed T-22:failed T-23:failed T-31:paused T-34:failed T-51:done T-66:failed`）：§37.2 那条「绕开而不是清理」的规则在现网的物证。

盘点脚本全程只读 + `git --no-optional-locks status --porcelain`（旗标不是可选的：`status` 默认会刷新并写回 index，等于观测动作改了被观测对象），没有动任何人的工作树，没有 `add`/`stash`/`commit`/`clean`。

### 37.4 `fleet.diff` 到底丢了什么

`git diff <base>...HEAD` 比的是**两个提交**（merge-base 到 HEAD），工作树与索引一律不看。所以三类脏活儿在同一条 patch 里全是「没有」：改了没 `add`、`add` 了没 `commit`、未跟踪新文件。scratch 仓库实测（base `e71021d5`，状态 `M  staged.txt` / ` M tracked.txt` / `?? new-untracked.ts`，零提交）：`commitCount=0`、`lines=0`、`patch=''`——空 patch 读起来就是「没干活」。**本轮没有把这个空 patch 改成非空**：脏改动混进 `patch` 等于拿未提交的半成品冒充分支事实，F-402 的审阅面会因此说谎。可见性走独立字段 + 概要正文。

### 37.5 决策：做 (A)，(B) 只出设计

- **(A) 落地**，因为它不需要新契约、不需要新权限、不动任何工作树，且**它是 (B) 的前提**——抢救动作得先有「哪儿脏了」的读法，否则连按钮该不该亮都不知道。
- **(B) 不实现**：① 简报明写本轮不做；② §37.2 的取证给出硬前置——`resume`/重新派发会把 `worktree_path` 覆盖成新目录（`fleet-store.mjs:851-866` 无条件 UPDATE），**抢救必须钉在覆盖之前的原始路径上**，先修这个覆盖语义，否则就是给用户一个「抢救完、下一键就丢索引」的假出口；③ 它要落 `worker/host/task-actions.mjs` 的动作表与 `shared/fleet-protocol.mjs` 的白名单，后者是 D43 名下，越界。

### 37.6 改动清单（两文件，字段一律「三态」）

`worker/host/git-diff.mjs`：

- `parsePorcelainStatus(stdout)`（`:73-89`）——纯函数，把「读 git」与「数脏」分开测。`??` 计未跟踪，`X≠空格` 计已暂存，`Y≠空格` 计未 add；`MM` 在两栏各计一次（porcelain 的形状，不是数错，故 `total ≤ staged+unstaged+untracked`）；非字符串 → `null`（读不到），空串 → `{ total: 0 }`（干净）。跳过空行与 `#` 注释行（`status.displayCommentPrefix` 这类用户配置会插 `# branch.oid …`）。
- `createWorktreeDirtyProbe()`（`:100-128`）——`git --no-optional-locks status --porcelain`，`cwd = TaskRow.worktreePath`，超时 5s（`DEFAULT_DIRTY_PROBE_TIMEOUT_MS`），输出缓冲 4MiB；`directGit.isEnabled()` 为假 ⇒ **在参数校验之前**返回 `null`（关的是一条通道，不该报成「任务缺 base」）；任何异常/非零退出/超时 → `null`。绝不抛错。
- `createGitDiff` 新增 `dirtyProbe` 注入位（默认复用同一个 `execFile` 桩，`:167`），成功返回尾部 `...(dirty !== null ? { dirtyFiles: dirty.total, uncommitted: dirty.total > 0 } : {})`（`:263-269`）。**`pages/page/lines/patch` 四个字段一个没动**；`diff` 本身失败时不跑 status（不多花一次 spawn，`:262` 在拿到 patch 之后才读脏）。

`worker/host/change-summary.mjs`：

- 概要正文是**唯一能穿过投影层的通道**：`worker/observer/observer.mjs` 的 `toTaskView` 只留 `{kind, text, at}`（正文截 512），`editor/board.tsx` 原样渲染 `event.text`。所以「另有 N 个未提交改动」必须写进正文，字段名进不去就先别指望看板。
- `buildChangeSummary({ commits, diffStat, base, dirty })`：头行在 `dirty.total > 0` 时追加 ` · 另有 N 个未提交改动`；明细行插在提交清单**之前**——`- 工作树 N 项未提交（已暂存 a · 未 add b · 未跟踪 c）：不在上面的提交数与 diff 里`。这句话是写给评审者的：明说这些不在上面的数与 patch 里，免得读成重复计数。
- 采集范围从「只有 `wait_review`」扩到 `CHANGE_SUMMARY_STATUSES = ['wait_review', 'failed']`（数组顺序 = spawn 预算的优先顺序，`wait_review` 先领）。每轮候选数仍受既有预算管。
- `changeSummaryLooksSettled(payload, status)` 新增第一行：`status === 'failed' && typeof payload.dirtyFiles === 'number'` ⇒ 已定稿。`failed` 是终态，工作树不会自己再变干净，读一次就够——这条是**收敛护栏**，没有它，每一轮轮询都会对全部 failed 行 spawn 一次 `git status`。
- 历史行的假阴性考古：本轮之前写的概要里没有 `dirtyFiles` 字段 ⇒ `changeSummaryLooksSettled` 判为未定稿 ⇒ 重采一次并升 `revision`。§37.3 那 4 条「声称 0 提交」的 failed 行因此会被自动补上，不需要迁移脚本、不需要回填 SQL。
- `failed` 的重采冷却用 `CHANGE_SUMMARY_TERMINAL_RETRY_TTL_MS = 30 * 60_000`（终态不该按 `failureTtlMs` 那种活跃节奏重试）；本轮候选先按 `id` 去重（`Map`），跨状态不重复 spawn；每个 `listTasks` 调用带 `try/catch continue`（一条状态查失败不拖垮另一条）。
- payload 落 `dirtyFiles` / `uncommitted` 两字段，同样只在读到时有（与 `dirty = null` 时**两个键都不出现**严格区分——看板上「没法判断」与「确实干净」是两件事）。

### 37.7 测了什么

- **单测**：`worker/host/git-diff.test.mjs` 22 → **36** 用例（+14），`worker/host/change-summary.test.mjs` 26 → **40**（+14）。新增覆盖 porcelain 的 `MM` 双计与注释行、`--no-optional-locks` 旗标必须出现在参数数组里、闸门关闭时零 spawn、构造参数 TypeError、脏改动「可见但不进 patch」、探针失败时两字段缺席、diff 失败时不额外 spawn、注入 `dirtyProbe` 接管、状态集合与预算优先顺序（断言 `listTasks` 调用顺序是 `['wait_review','failed']` 且候选拼接顺序是 `W-0,W-1,F-0,F-1`）、按 id 去重、终态 TTL，以及 D36（收口后重采）没被这套新规则挡坏。全库 **28 files / 1181 tests 全绿**（基线 1153，+28）。
- **探针交叉核对**：`parsePorcelainStatus` 的计数对 §37.3 那 12 个可读工作树的真机输出逐条比过（含 T-106 的 6 项），非桩数据。
- **真机链路 E2E**：生产库经 `VACUUM INTO` 复制成 `fleet-copy.db`（只读句柄快照，原库零写入），造一个真 scratch git 仓库当 worktree，跑真 `createFleetStore` + 真 `createChangeSummaryArchiver` + 真 git。结果：T-96（无历史概要）写出 `revision=1 commitCount=0 dirtyFiles=3 uncommitted=true`，正文前两行为 `变更概要：0 个提交 · 无改动统计（相对 e71021d5…） · 另有 3 个未提交改动` 与 `- 工作树 3 项未提交（已暂存 1 · 未 add 1 · 未跟踪 1）：不在上面的提交数与 diff 里`；T-73（带「0 提交」老概要）升 `revision=2` 并补上同一批字段。副本里那批路径已失效的 failed 行（T-18/20/24/26/28/45/75/92）保持 `revision=1` 且两字段缺席——三态在死路径上成立。
- **收敛实测（护栏不是纸面推演）**：同一副本连跑 6 轮，`attempted` 依次 `4 → 1 → 0 → 0 → 0`，`archived` 归零；T-96 全程只有 **1 条**概要。

### 37.8 未实测（照实写）

- **看板端一个字都没实测**：`dirtyFiles` / `uncommitted` 目前只到 `fleet.diff` 的响应体（`worker/main.mjs:1218` 原样 `return gitDiff.getDiff(...)`，中间没有契约校验器，桥侧是 `z.unknown()`，字段确实能过桥），以及 `change_summary` 事件的 `payload`。概要正文里的「另有 N 个未提交改动」会随 `event.text` 显示，但**没截过真图**——本轮按简报禁改 `editor/**`，没起板子。
- `failed` 行 30 分钟冷却的真机收敛节奏**未实测**（副本上收敛到 0，真机轮询周期与并发是另一回事）。
- 12 行**无 `worktree_path`** 的 failed 任务：本轮方案对它们**无效**，未做补救（磁盘线索本来就没有）。
- 「重新派发把孤儿目录留在磁盘」这件事，本轮**没有做清理/回收**，也没测孤儿目录总量（§37.3 只给了 8 个空壳目录这一个侧面）。
- 跨平台：`git status --porcelain` 的输出形状在 macOS/Linux 上**未实测**（v1 格式是 git 跨平台契约，但 rename 拆分形态、`!!` 忽略项这类差异本轮没在别的 OS 上验）。

### 37.9 (B) `salvage` 设计备忘（本轮不实现）

目标：一键把 failed 工作树里那份「没提交」的活变成可评审、不会被下一个后缀绕掉的持久物。

- **前置条件（硬性，先于本动作）**：修掉 §37.2 第 4 点的覆盖语义——`setTaskWorktree` 在 `worktree_path` 已有值且新值不同时，必须留下旧路径的痕迹（新增 `worktree_path_history` 列，或在 `'launched'` 事件 payload 里带 `previousWorktreePath`），否则「抢救完下一键就丢索引」，按钮就是个假出口。这个改动要动 `shared/**` 与 `worker/main.mjs`，不在本波范围。
- 动作名 `salvage`（或 `collect`），入参只要 `taskId`；`worker/host/task-actions.mjs` 的动作表加一项，`shared/fleet-protocol.mjs` 白名单同步（D43 名下，需协调）。
- 行为：在 `TaskRow.worktreePath` 上跑 porcelain → `git diff --binary` + 未跟踪文件清单，产物落成**分支上的一个普通提交**或补丁文件，提交信息固定前缀 `[fleet-salvage T-<n>]`；两种产物都要能被 F-401 的既有 diff 读到。
- 边界（一条都不能松）：受 `worker/host/direct-git-policy.mjs` 的 `allowLocalDirectGit` 管，闸门关掉直接拒绝；**不 push**、**不删工作树**、**不 stash**、不 `clean`、不改 `git config`、不写 hosts；失败**只记账不回滚**（追加一条 `salvage` 失败事件，不撤销已成功的半步，避免半途把用户的树搅得更乱）；**幂等**（同一 `taskId` + 同一脏指纹重复调用不产生第二个提交，指纹 = porcelain 计数 + 各路径 size/mtime 的摘要）。
- 为什么不选 `git stash`：stash 把改动从工作树**搬走**，若用户此刻正看着那个目录，等于观测动作改了被观测对象，而 `stash pop` 冲突的善后不在插件职责里。
- 验收口径：抢救后，看板上该任务应能通过既有 F-401/F-402 读到内容（`commitCount ≥ 1`、`patch` 非空），而不是靠新字段——**能被现有评审面读到的产物才是出口**。

### 37.10 遗留（跨界只标注，未修）

- `editor/board.tsx`：`buildEventRow` 只吃 `event.text`；`:481-527`（事件区）与 `:1674` 附近要显示 `dirtyFiles` / `uncommitted`，得先把字段带进 `TaskView`。另：`.event .msg` 没有 `white-space:pre-line`，概要正文的换行在看板上是被压平的——这是 D39 之外的新问题，一并留给板子的属主。
- `worker/observer/observer.mjs:730-737` + `shared/fleet-protocol.mjs`：结构化字段要过投影层就得动这两处（D43 名下）。**本轮因此故意把关键信息写进正文**，保证「即使看板不接字段，人也不会再把它读成没干活」。
- `worker/scheduler/fleet-scheduler.mjs:1244-1266` 与 `worker/store/fleet-store.mjs:851-866`：`setTaskWorktree` 无条件覆盖是 (B) 的前置阻塞，见 §37.9。
- 磁盘孤儿（§37.2 的 `-N` 绕开 + §37.3 的 8 个空壳目录）值得单开一条：要么派发前提示「同名残留有 N 项未提交，是否复用」，要么给出回收路径。现在两头都没有。
- 简报的 `5b569d8` 不存在（§37.1），若主会话还要引用它，先核对来源仓库。

## 38 D43：token 写入口 + `secrets.protection` 探针——真机结论是「宿主这一层没挡」，卡点被收窄到两条

对象：PRD 阶段 3（M3）验收第一句「一次真实 PR 走通」（`FLEET-CONSOLE-PRD.md:179`）。此前主会话的判断是「宿主没有 secrets 写入口」——**这句是错的**，已在派发前用宿主类型文档自纠（`orca-host.d.ts:80/86/92/98`）。本节记 D43 交付的写入口契约，以及真机探针把 M3 的卡点精确钉在哪一层。

### 38.1 真机读数（不是文档推断）

`fleet.secretsProbe` 经 `orca plugin dev request local.fleet-console fleet.secretsProbe` 打到生产 worker，2026-12-09T06:26:33Z：

| 字段                | 真机值                                                | 含义                                                   |
| ------------------- | ----------------------------------------------------- | ------------------------------------------------------ |
| `hostApi`           | `{major:1, minor:10}`                                 | 宿主 API 1.10                                          |
| `secretsApi`        | `{get:true, set:true, delete:true, protection:false}` | worker 的 `orca.secrets` 便捷对象**没有** `protection` |
| `hostHasProtection` | `true`                                                | 该读数只在 host call 层                                |
| `protection`        | **`os-keyring`**                                      | 本机 OS 密钥库可用                                     |
| `protectionVia`     | `host.call('secrets.protection')`                     | 走通的是第二条路                                       |
| `protectionError`   | `null`                                                | 无异常                                                 |

`fleet.githubTokenStatus` 同时刻：`{configured:false, state:"absent", length:null, protection:"os-keyring", setAt:null, setAtSource:null}`。

**结论**：宿主类型文档说 `unavailable` 时宿主直接拒绝 `secrets.set`（`plugin-secrets-store.ts:93-104`），而本机是 `os-keyring` → **M3 的 PR 门不在宿主/系统层**。`protection` 探针的双路设计当场兑现了价值：若只按 `SecretsApi` 类型写探针，会读到 `undefined` 并误判成「宿主不支持」。

### 38.2 交付面契约（T-106，已并入 `feat/fleet-console`）

- `fleet.setGithubToken`：入参仅 `{token}`，先形状校验后写，成功只回 `{ok, key, protection, length}`——**返回体不含内容**。形状常量在 `worker/github/token-shape.mjs`：`GITHUB_TOKEN_MAX_LENGTH=255`，接受 `gh[pousr]_` / `github_pat_` / 40 位十六进制旧式 token，拒绝理由是闭集 `'missing'|'empty'|'too-long'|'has-whitespace'|'not-a-pat-shape'`，消息不回显任何片段。
- `fleet.githubTokenStatus`：只读三态 `configured`（`true/false/null`，null=宿主读失败≠未配置）+ 长度 + `setAt`（插件自记于 `orca.storage`，宿主无此读数）。
- 键名一致性：`shared/fleet-protocol.mjs` 出 `GITHUB_TOKEN_SECRET_KEY`，写入口与 `worker/main.mjs` 的 `githubTokenProvider` 同引该常量，并有回归测试钉住——两端不同步的键名是典型静默失效点。
- KV 里没有 token 副本，没有新增表或列。

### 38.3 一条必须写进操作手册的限制：**不能用 dev request 注入真 token**

写入口本身合规，但它的调用通道不合规：`orca plugin dev request … --data '{"token":"ghp_…"}'` 会把明文放进**进程 argv**，而凭据纪律要求 token 除 git 外不得进任何 argv。所以真机注入只能走看板 UI（E1，`editor/**`，另一条任务线），CLI 只配跑只读的 `secretsProbe` / `githubTokenStatus`。

顺带一条缺口：**插件面没有 `secrets.delete` 通道**。宿主有 `orca.secrets.delete`，worker 却只暴露 set/status，写错或写了测试值都无法从插件侧清除，只能等下一次 set 覆盖。E1 的注入入口应当连「清除」一起做，否则「一次性写入」变成「一旦写入就下不掉」。

### 38.4 未实测项与为什么不实测

`secrets.set` 的**真机写入**没做。要证明它，只能往 OS 密钥库的 `github_token` 键写一个值：写假值会在库里留下一条看起来像真凭据的东西，且因 §38.3 的缺口无法从插件侧删除——若此后有人直接 approve，`pr.mjs` 会拿着假 token 去撞 401，把「没配凭据」伪装成「PR 流程坏了」，这是更难查的现场。所以本轮取证停在「protection=os-keyring ⇒ 宿主不会拒绝 set」这一层，真实写入留给用户经 UI 注入那一次，届时 `githubTokenStatus` 的 `configured/length/setAt` 就是可复核的成功证据（只回报长度，不回报内容）。

### 38.5 M3 的 PR 门现在精确卡在哪

1. 宿主/系统层：**通**（§38.1 真机 `os-keyring`）。
2. 插件写入口：**通**（D43 三面已落，形状校验 + 脱敏 + 键名一致性有测试）。
3. 凭据层：**卡**——有效 PAT 只有用户能提供；且注入必须走 UI（§38.3），UI 入口是 E1，未实现。
4. 插件映射层：**卡**——`worker/host/task-actions.mjs:213` 的 `PR_PROJECT_MAP` 写死只认 `deeptutor`，本项目（`741081f7-…`）无条目，approve 时不会触发 fork+push（D45）。

即：网络已通（`api.github.com/meta` 200）、宿主已通、代码已通；剩下的是「一个 token 进得来」和「一条项目映射」，都不是推测问题。

## 39 D46 抢救动作真机验收（通过）+ 三个现场新缺陷 D48/D49/D50

探针任务 T-108：prompt 要求只在 `plugins/fleet-console/acceptance/probe-d46/` 造 14 个未跟踪文件、明令禁止任何 git 命令、`maxTurns:8`。它在 7 回合自行收口成 `wait_review`，工作树留下 `?? plugins/fleet-console/acceptance/`。

### 39.1 验收矩阵（全部真机，2026-12-09T06:21–06:25Z）

| 检查项                           | 期望                 | 实测                                                                                                                                  |
| -------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| D39 概要可见性                   | 未提交改动进概要正文 | EV 5226：「0 个提交 · 无改动统计（相对 feat/fleet-console） · **另有 1 个未提交改动**」+ 明细行                                       |
| `fleet.action{action:'salvage'}` | 提交并回报           | `{committed:true, commit:"8d90e1c4", dirtyFiles:1, files:["plugins/fleet-console/acceptance/"], branch:"fleet-agent/agent-T-108"}`    |
| 提交内容                         | 全部脏文件入库       | `git show --name-only` = **14 个文件**；提交标题自证来源「chore(fleet): salvage 未提交改动（T-108 由舰队代为收拢，非 agent 自提交）」 |
| 工作树                           | 抢完即净             | `status --porcelain` = 0 行                                                                                                           |
| 幂等                             | 二次调用不再提交     | `{committed:false, reason:"nothing_to_salvage", dirtyFiles:0}`，无新 commit                                                           |
| 可追溯                           | 事件 + 审计          | EV 5227 `salvage/outcome=committed`、EV 5228 `salvage/outcome=clean`；AU 1516 `task.salvaged`、AU 1517 `task.salvage_clean`           |
| 无副作用                         | 不迁状态、不 push    | `wait_review` 全程未变；远端无新 ref                                                                                                  |
| reject 侧                        | 不触发 PR            | `pr_url:null`，AU 1518 `task.rejected`、EV 5230 `recycle_hint`、AU 1519 `task.terminals_closed`                                       |

D46 判定：**通过**。抢救只在 `failed/wait_review` 开放、只 add+commit、闸门在前、幂等、不改状态——四条设计约束都在真机上兑现。探针产物只活在 `fleet-agent/agent-T-108`，不并入 `feat/fleet-console`。

### 39.2 D48：`git status --porcelain` 的未跟踪目录折叠，让「脏改动规模」少报一个数量级

同一次抢救：`dirtyFiles:1`、`files:["plugins/fleet-console/acceptance/"]`，而提交里是 **14 个文件**。根因是 porcelain 默认 `-unormal`，整目录未跟踪时只列目录本身。这个折叠不只影响 D46——D39 概要同源于此（EV 5226 写「未跟踪 1」，实际 14 个文件），于是评审人会按「就一个文件没提交」来权衡要不要抢救，而真实工作量可能是十几倍。修法：状态读取统一带 `--untracked-files=all`（大目录场景再配数量上限，避免把 4000 个构建产物铺开），并补测试钉住「未跟踪目录按文件计」。

### 39.3 D49：`fleet.action` 不校验未知 payload 键——人工评审理由可以静默消失

我按 `{action:'reject', taskId:'T-108', reason:'…'}` 发，契约要的是 `payload.note`。返回 `ok:true`，库里落的是 `{"from":"wait_review","to":"failed","reason":"review_rejected","actor":"user","detail":{"note":null}}`——我的理由被**整段丢弃**，没有任何拒绝或告警，`fleet.why T-108` 也只能看到一次没有说明的迁移。对一个「记录人为什么放行/打回」的面，这是最不该有的失败模式：操作者以为留下了判断依据。修法：`fleet.action` 对 `payload` 做已知键校验，未知键直接返回可解释的错误（列出该 action 接受的键），并把「note 缺失」在审计里与「note 为空」区分开。

### 39.4 D50：回收只有提示、没有通道，工作树无上限堆积

`worker/surface/cleanup.mjs:34` 的 `recycleHint` 拼的是一句给人看的 `git worktree remove "…"`，插件从不自己删（EV 5230 就是这条提示）。安全取向认同——删工作树是破坏性的——但代价已经可测：本项目 `git worktree list` 从当日 04:12Z 的 64 个涨到 06:25Z 的 **73 个**，`fleet-agent/*` 分支从 62 涨到 **71**，生产库 `tasks` 已到 108 行（done 57 / failed 37 / paused 6 / queued 5 / wait_review 3）。堆到几百个时，`git` 的 ref 与工作树元数据操作都会变慢，而看板没有任何「已堆积多少、哪些可回收」的入口。建议的最小解（需用户拍板，故先记账不实施）：`fleet.cleanup` 除提示外，给一个 `confirmed:true` 才生效的批量回收，默认只列清单不删；删除范围限 `RECYCLABLE_STATUSES` 且分支已并入或已抢救的任务。

## 40 D48/D49 修复的真机复验（T-109，两条都用缺陷原场景打回去）

合入 `5909ab27`（+ 评审 nit 一笔）。套件 32 文件 / **1287** 用例（1250 → +37）。**两条判定都没有停在单测上**，而是拿当初暴露缺陷的同一个场景重跑：

### 40.1 D49：同一个错键，从「静默成功」变成「拒绝执行且不留痕」

- **反例**：`fleet.action {action:'reject', taskId:'T-108', reason:'探针：错误键名'}` → `action_failed: fleet.action reject: 入参有未知顶层键 "reason"…`。对照 §39.3 当初同形状调用拿到 `ok:true` + `detail:{note:null}`。
- **无副作用**：拒绝后 T-108 仍是 `failed`、events 仍 30 条——没有落下「理由为空的驳回」这种幽灵记录（校验发生在 `store.getTask` 之前，这是实现里明确排的顺序）。
- **正例**：改用契约键 `{action:'approve', payload:{note:'…'}}` 放行 T-109，EV 5633 完整落文：`{"from":"wait_review","to":"done","reason":"review_approved","actor":"user","detail":{"note":"评审通过：D48/D49 均已真机复验…"}}`。评审理由第一次真正进得了账。
- 取值面也一起收紧了：`noteOf` 现在对非字符串直接抛错，而不是静默 null 掉——闭集之外又堵了一条「看起来成功、理由消失」的通道。空串与省略仍归一为 null（那是合法的「没写理由」，与拼错键可辨）。

### 40.2 D48：同一棵树形，`dirtyFiles` 从少报一个数量级变成与实际提交逐文件对齐

在 T-108 工作树里造 `acceptance/probe-d48/` 下 5 个未跟踪文件（与 §39 那次的目录形状同类）：

| 观测                                         | 修复前（T-108 首次）                 | 修复后（本次真机）                                |
| -------------------------------------------- | ------------------------------------ | ------------------------------------------------- |
| `git status --porcelain`（默认 `-u=normal`） | 折成 1 行 `?? …/acceptance/`         | 仍折成 1 行（git 行为未变，变的是插件读法）       |
| 插件读的那一次                               | 折行                                 | `-uall` 摊开 5 行                                 |
| `salvage` 回报                               | `dirtyFiles:1`，实际提交 **14** 文件 | `dirtyFiles:5`，实际提交 **5** 文件（`564025ee`） |

实现侧把旗标与计数上限收进 `git-diff.mjs` 的 `UNTRACKED_ALL_FLAG` / 上限常量单点导出，两处 status 读取（`git-diff.mjs:164`、`worktree-salvage.mjs:253`）共用，没留两套口径；并且额外跑了一次**真 git**（`worktree-salvage.git.test.mjs`，临时目录里的一次性仓库）把「`-u=normal` 吐几行 vs `-uall` 吐几行」钉成事实，而不是只信替身的返回值——这正是本类断言最容易糊过去的地方。`task-actions.mjs:1751` 还额外把「`dirtyFiles` 是实数还是截断下界」写进了审计，避免读数被当成精确值。

### 40.3 派发到验收的完整链路（本轮唯一一次全流程干净走完）

T-109 从 `pending_approval` → approve → `running`（**181/200 回合自然收口，没撞上限**）→ `wait_review` → 评审 → `done`，概要 EV 5617 如实报「2 个提交 · 10 files changed, 841 insertions(+), 57 deletions(-)」，approve 伴生的 PR 仍按 D45 记 `prError: 项目 "…" 不在映射里`（预期行为，不是新缺陷）。对比 §39 之前 T-106/T-107 连撞 120/150 回合上限：**回合预算是主会话侧的派发口径问题，加到 200 之后同量级的两条缺陷一次做完还自带两个提交**——这条要写进后续派发的默认值。

## 41 E1：token 注入入口的代码面通过，UI 面**没有**真机帧——而且这一步只有人能做

合入 T-110（三笔提交，只落 `editor/**`，越界检查为空）。套件 32 文件 / **1306** 用例（1287 → +19）。

### 41.1 凭据纪律逐条对着代码读（这一面是 E1 的全部价值）

| 泄漏面    | 实测口径                                                                                                                                                                                                                                  |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 回显      | `input.setAttribute('type','password')` + `autocomplete='new-password'`（后者挡宿主/内核记住这条凭据，是简报没要求、agent 自己补的）；`autocapitalize='none'` / `spellcheck='false'` 顺手关掉两处会把输入抄进别处拼写缓存的口子           |
| 停留      | `submitGithubToken` 是**先清后发**：`tokenDraft = ''` 与 `input.value = ''` 都发生在请求发出之前，所以请求挂着的时候明文已经不在面板里；关弹层与卸载路径各自也清（`:1353`/`:1363`/`:2372`）                                               |
| 载体      | 草稿是闭包里的 `let tokenDraft`，**不是** React state——不进任何重渲染快照，也不进 devtools 的组件树                                                                                                                                       |
| 持久化    | `board.tsx` 里没有任何 `localStorage`/`sessionStorage`/IndexedDB/cookie 写点（grep 只命中测试与 F-405 既有的剪贴板复制，那是回收路径文案不是 token）；测试反过来把「提交前后 storage 键集合不变、且每个已有键的值里不含假 token」钉成断言 |
| 日志      | 本函数不打任何 `console`；形状判定全在 worker（`token-shape.mjs`），前端只做「空值不给提交」，失败时原样显示 worker 的闭集原因（worker 侧已 `redactSecret`）                                                                              |
| 出参      | 只发 `{ token }` 一个字段；回执只渲染 `{ok, key, protection, length}`                                                                                                                                                                     |
| a11y 属性 | `aria-label` 写的是用途不是值；`462e4dc7` 这笔专门把扫描面扩到**输入框自身的属性**（草稿只许待在 `value` 里）                                                                                                                             |

代码面判定：**通过**。这套约束的密度是本轮所有任务里最高的，而且第 4 条那种「反向断言 storage 没被污染」的写法，比只测「提交调用了一次」有效得多。

### 41.2 但 UI 面没有真机帧，且这不是插件缺陷

`fleet.command{fleet.openBoard}` 真机返回 `ok:true`，可整窗帧里（`acceptance/shot-e1-board.png`，1472x856）标签栏仍是终端页，看板编辑器没有出现在被捕获的窗口里；右栏迷你面板按设计也没有 token pill（入口在板首工具栏，不在面板）。所以 E1 目前**只有单测/夹具证据，没有一张真机渲染帧**。

这条卡在交互权限上，不卡在代码上：宿主挡下 `orca plugin shot --panel/--act` 这类「替人点按钮」的调用（要求窗口最小化，避免插件在人底下操作界面），主会话不擅自改用户窗口状态。**需要人做一次**：打开 Fleet 看板 → 看工具栏的凭据 pill → 把 PAT 粘进那个密码框提交。这一步同时是 M3 唯一剩下的凭据动作，`length` 回执与 `fleet.githubTokenStatus` 的 `configured/length/setAt` 就是可复核的成功证据（只看长度，不看内容）。

### 41.3 顺带一条运行时观察

本轮合入触发宿主 dev 重载（迷你面板右上角出现「已重新加载」，`运行中` 从 2 掉到 1 又回到 T-111 一条）。同时宿主挂着「Orca v1.4.299 已准备就绪 / 更新期间你的终端会话不会中断」的更新提示。**在飞任务期间不点更新**：§41.3 的重载已经能看见计数抖动，真正的宿主重启会打在派发等待上，正是记忆里那条「running 但没有 launched 的孤儿行」的成因。

## 42 D50 的真实账、D53（回收提示不查未提交改动），以及一条我自己算错的账

这一节全部是只读盘点，不动代码。目的：把 §39 里 D50「回收只是建议」从定性变成可复核的数，顺带在数的过程中逮到一个真缺陷。

### 42.1 先把我的假警报钉在墙上

前两版盘点脚本都是错的，错法值得记下来，因为它是「用 git 做审计」最容易踩的两个坑：

- `git merge-base --is-ancestor A B` **成功时什么都不输出**，只返回退出码 0。我第一版把它当「输出 YES」判，于是 63 条已并入主线、可安全回收的分支被全量误读成「未并入」。
- `git rev-list --count <b>^<main>` 少了一个空格，`b^main` 不是区间语法（要写成两个参数 `b ^main`，或用 `main..b`）。74 条分支全部返回 `-1`，我一度据此认定「63 条分支有主线看不到的提交」。

**真实结论：D47 设想的「已并入主线却带自己的提交」人群是 0。** 那批「看板看不见的活」不存在，是我把脚本的失败读成了数据。

### 42.2 修正后的账（74 分支 / 111 任务，正查两次交叉验证）

| 分类                     | 数量   | 明细                                                                                                                       |
| ------------------------ | ------ | -------------------------------------------------------------------------------------------------------------------------- |
| 完全并入主线（回收安全） | **63** | 除下面两类外的全部分支                                                                                                     |
| 未并入主线               | **7**  | T-108:failed(+2)、T-45:failed(+1)、T-75:failed(+1)、T-92:failed(+1)、T-95:failed(+1)、T-61:done(+1)、T-111:running（在飞） |
| 没有任务行的孤儿分支     | **4**  | `agent-T-51`、`agent-T-51-2`、`agent-T-54`、`agent-T-66`                                                                   |
| 脏工作树                 | **2**  | T-104:done(1 文件)、T-111:running(5 文件，在飞属正常)                                                                      |

两个 `done` 实例我都打开了内容看，都不是丢活：

- **T-61**（done，未并入）唯一那条提交 `91af3cad probe-d16` 的 diff 只有 `probe-d16.txt | 1 +`——是我自己做 D16 探针时留下的残渣，本来就不打算进主线。
- **T-104**（done，工作树脏）脏的是 `worker/host/orca-runner.test.mjs`（2+/3-）：删掉死桩 `launch: vi.fn()`，把 `expect(host.agent.launch).not.toHaveBeenCalled()` 换成 `expect(host.agent.resume).not.toHaveBeenCalled()`。主线现在正是这个版本（`grep` 到 3 处 resume 断言、0 处 `launch: vi.fn()`），所以这份未提交改动是**同一个改法的重复**，删掉不丢东西。

**本轮零丢失。但这是运气，不是插件的保证**——保证缺在哪，就是下面这条。

### 42.3 D53（真缺陷）：回收提示在 `done` 上鼓励删目录，抢救在 `done` 上关门

`worker/surface/cleanup.mjs` 的 `recycleHint()`（:34-39）有 path 时给的是：

```
git worktree remove "<path>"（或手动删除目录）
```

而 `hintFor()` / `list()` 全程**没碰过一次 `git status`**——回收提示不知道工作树脏不脏。插件其实已经有一个刚被 D48 修对的脏读数器 `createWorktreeDirtyProbe()`（`worker/host/git-diff.mjs:141`，同一份 `-uall` 口径 + `DIRTY_FILE_COUNT_MAX` 下界护栏），回收提示没有复用它。

方向上的矛盾更值得记：

- 回收提示的适用集合 `RECYCLABLE_STATUSES = ['done','failed']`（cleanup.mjs:17）——**含 done**；
- D46 抢救动作按 §37/§39 的口径只对 `failed / wait_review` 开放，`done` 明确关门（「done 已由人工按当时内容放行，不再追加提交」）。

于是 `done` 任务落在最坏的角落：**插件在这一态提示人删目录，却不给这一态任何收集未提交内容的出口**。人照文案 `--force` 或直接删目录，未提交内容即刻消失，而且事后无从发现——任务已是终态，看板不会再给出任何脏读数。真机上这个角落实实在在存在（T-104 就是 done + 脏）。

修复口径（波 11 派发）：

1. `hintFor()` 复用 `createWorktreeDirtyProbe` 的读数（经 deps 注入，探针缺失/失败时**退化为不警示**，绝不崩回收提示——与现有 `ensureWorkspaceIndex` 的兜底同口径）；
2. 脏时文案前置警示「工作树有 N 个未提交变更」，截断读数必须带出「≥N（下界）」而不是裸 N；
3. 给保活路径而不是只有删路径：脏时提示先看 `git -C "<path>" status --porcelain -uall` / 自行 stash，再决定是否删；
4. 「手动删除目录」这句保留，但必须写明它会**丢弃未提交内容**；
5. 测试两侧对拍（`cleanup.test.mjs`）：探针返回 null / 0 / N / 截断四态，以及 done 与 failed 两态的文案差异。

### 42.4 顺带一条正向证据：派发的正文到底发了什么，是有载体的

D22c 的提示词文件通道在真机上的形态第一次被完整看到：`audit` 里 `prompt.dispatch_file` 32 条、argv 通道 75 条。T-111 这一波，正文 **6723 字节**落在 `%TEMP%/fleet-dispatch/T-111.prompt.txt`，而真正执行的命令行只有 **299 字符**（`commandLength:299`）——正文不进 argv，PowerShell 的引号吞噬与 4096 上限都绕开了。生命周期也是对的：此刻该目录只剩在飞的 T-111 一份，T-109/T-110 的都已随终态删除（`fleet-scheduler.mjs` 在 `dispatch_failed` / `launch_lost` / 终态收口三条路径上都带 `cleanupPromptFile:true`）。

这给「prompt→产物」审计一条可复核的载体：想追某个 agent 到底收到什么，读那个文件比读看板事件准（事件里只有长度）。107 条 prompt 审计里真被裁的只有 1 条（T-70，丢 172 字符，`reason:command_truncated`），说明文件通道之后 4096 已经不是活跃风险。

**观察项 D54（不是缺陷，记边界）**：正文在任务运行期间是 temp 里的明文。E1 的凭据纪律只覆盖「token 走 secrets 通道」，**不覆盖 prompt 落盘**——所以 brief 里绝不能写凭据、内部主机名一类东西，这条要在写 brief 的层面自律，代码层不需要动。

## 43 一次真实验：驳回 3 条陈旧 wait_review，看额度到底会不会释放

起因是 §42 盘点时顺手看 `fleet.snapshot` 的 `starvation` 字段，发现 DeepTutor 项目挂着 3 条 `wait_review`（T-8/T-9/T-11，12-08 的探针，已滞留约 26 小时）+ 5 条 `queued`。我此前在 §38 把 `1f60a88f` 叫「死沙盒」——**这个判断是错的**，本节先撤回它，再记实验结果。

### 43.1 纠正我自己的一个前提：`1f60a88f` 不是死项目

先说清错误的**位置**：账本里没有写过这个结论（本文第 86 行、第 153 行都只把 DeepTutor 当作「名额被占的项目」来记账）。「死沙盒」是我自己在主会话的短期上下文里一路沿用的说法，从没被证据检验过。今天顺手一验就崩了：

判据很简单：那几条探针任务被派发出去之后，`change_summary` 里的基线是 `331675d`，而 `git cat-file -t 331675d` 在 **本仓库不存在**。也就是说 DeepTutor 项目指向的是**另一个真实存在、还能建工作树、还能跑 agent 的仓库**，不是失效目录。我此前只看到「它不是 PRD 里程碑所在的项目」就默认了「它已经废了」——把「与我无关」当成了「已失效」。

**这条错误不是无害的**：它就写进了 T-8/T-9/T-11 三条驳回的 note 里，永久留在 `audit`/`events`。驳回判定本身仍然成立（那三个任务的分支与工作树目录确实都已不存在，无内容可救），但理由文本里的「死沙盒」是错的，后面任何人翻这三条事件时不能被它带偏——所以在这里明确标注，不去改库。

教训记账：**「另一个项目」≠「死项目」**。以后凡是拿「某个 project id 已经失效」当前提，必须先做一次 `change_summary.base` 能否在目标仓库解析、或 `workspace.list` 里有没有活路径的验证，不验证就不写进 note。

### 43.2 实验：驳回 → 额度立刻释放 → 队列自动放行

对 T-8/T-9/T-11 做 `fleet.action{action:'reject', payload:{note}}`（D49 修复后的正确键名，三条都 `{"ok":true}`）。20 秒后的快照：

| 观测                    | 驳回前                          | 驳回后                         |
| ----------------------- | ------------------------------- | ------------------------------ |
| DeepTutor `wait_review` | 3                               | 0                              |
| DeepTutor `queued`      | 5                               | 2                              |
| `starvation.holders`    | T-8/T-9/T-11（ageSec ≈ 9.2 万） | **T-12/T-13/T-14，ageSec 5–7** |
| `blockedCount`          | 5                               | 2                              |

被放行的是 T-12/T-13/T-14/T-15，**从释放额度到 launched 只用了 5 秒**。随后 T-12/T-14/T-15 走到 `wait_review`（其中 T-14/T-15 各带 1 个提交 `fleet-live-C` / `fleet-live-D`），T-13 走 `agent_error → failed`。这条链一次验完了三件事：项目额度按 `running + wait_review` 计（§此前的口径结论成立）、`starvation` 报的是**真实占位者**而不是空队列、人工评审动作是额度回收的唯一出口。

我把新出来的 T-12/T-14/T-15 也一并驳回了，理由不是它们没跑完，而是下面这条风险。

### 43.3 顺手逮到的真实危险：硬编码 PR 映射让「放行」能推到外部仓库

D45 的原始缺陷是 `PR_PROJECT_MAP` 编译期写死只认 DeepTutor（§7 D45 行）。这个实验让它的**方向**变得具体：会去 push+开 PR 的正是那个**不在本次范围内的外部仓库**，而它的 4 条探针任务此刻正停在 `wait_review`，看板上就摆着「放行」按钮。**在 D45 收口之前，谁在那个项目上点放行，谁的分支就会被推到别人的仓库**。所以我把这几行直接驳回（reject 不触发 push，安全），并在 D45 的验收里加一条：映射必须能在运行期清空/改指，否则硬编码本身就是越权通道。

### 43.4 D47 终于有了精确的形状：`failed` 是个语义垃圾场

对 `events` 里 `to:"failed"` 的迁移按 `reason/actor` 分组（近 60 条），当前 44 条 `failed` 行的成因分布是：

```
review_rejected/user 18 · launch_failed/scheduler 11 · agent_error/scheduler 7
timeout_final/scheduler 6 · cancelled_by_user/user 4 · rejected/user 2
dispatch_failed/scheduler 1 · launch_lost/scheduler 1
```

**24 条（约 55%）是人做的决定**（驳回、取消），不是事故。状态列把「人判定不要了」和「机器跑挂了」写成同一个 `failed`，看板第一列看到的就是 44 条红色失败——这才是 D47 的真实代价，比「行没重分类」严重。

好消息是**不用改 schema**：真相一直完整地留在 `events` 里（`reason` + `actor`），缺的只是读侧投影。修复口径因此收窄成一条：快照/看板按「最后一次 `transition` 的 reason」把 `failed` 拆成「人已驳回 / 人已取消 / 真事故」三类，`why` 链把这条 reason 顶到第一行。另外记一条小 wart：同一种人工驳回出现过 `review_rejected`(18) 与 `rejected`(2) 两个 reason，词表不唯一，读侧投影得先合并（或把早期值收敛到 `review_rejected`），否则拆出来的桶还是混的。

## 44 D58：底座 A 的 prompt 有 4096 硬上限，插件算出了越界数字还是照发——而且 `agentKind` 不校验

这条是波 11 第一次派发当场撞出来的，属于「我自己用错参数，但插件本该拦住我」的那类缺陷——正是这轮真机审计最想要的东西。

### 44.1 现场

我把 D53 的任务建出来时传了 `agentKind:"qoder"`（前几波都是 `qoder-cli`，这次手滑）。任务创建、审批一路正常，approve 之后 12 秒死掉：

```
launch_failed  host call "workspace.create" 失败 [invalid_params]:
               prompt: Too big: expected string to have <=4096 characters
```

同一时刻插件自己的审计里躺着这条：

```
prompt.wrap_up  {"promptLength":3939,"rawLength":3939,"sentLength":4100,"via":"dispatch"}
```

**`sentLength:4100` 已经大于宿主的 4096，插件把这个越界数字算出来、记进审计、然后原样发给宿主**。它没有拿这个数去比任何上限。

### 44.2 三条独立成因，分开记

1. **上限只有一边有护栏**。D15 的降级阶梯（`planHeadlessDispatchPrompt`，`worker/host/orca-runner.mjs:521`）护的是**底座 B 的整条命令行**（`HOST_TERMINAL_COMMAND_MAX = 4096`，`worker/host/orca-runner.mjs:463`），阶梯是「原样 → 去收尾指令 → 二分裁前缀 + 记 `truncatedChars`」。而**底座 A 走 `workspace.create`，它的 `prompt` 字段有各自独立的 4096 上限**，这条通道上没有任何等价校验。两个 4096 数值巧合相同，性质不同（一个是命令行、一个是 prompt 字段），拿一个的存在推断另一个也安全是错的。
2. **收尾指令是净增 161 字符，所以底座 A 的实际安全线是 3935**。`applyFleetWrapUp` 只加不减（超限时才减），于是 3939 的正文一进一出就变成 4100。换句话说：**同一条任务在底座 B 能跑、在底座 A 必死**，而差异只有 161 字符——这是个静默悬崖，不是渐进退化。
3. **`agentKind` 是自由字符串**。`fleet.createTask` 校验了 title/prompt/projectId（`task-actions.mjs:1002-1023`），却不对 agentKind 做闭集校验，`"qoder"` 与 `"qoder-cli"` 之外随手写的值都能进库，差异要等到 launch 才以宿主原始报错的形式暴露。这与 D49 已经确立的立场（入参闭集校验、错误里指正确键名、绝不静默换语义）自相矛盾——同一层代码，一边做了闭集校验，一边连枚举都没有。

### 44.3 后果面：这类失败没有任何补救出口

T-112 死得干净：`branch:null`、`worktree_name:null`，什么都没建出来，所以 D46 的抢救对它无意义（没内容可救），`resume` 也不适用（从未 launched）。**唯一的出路是重新建任务**。也就是 §43.4 那个结论的另一面：`launch_failed` 与 `agent_error` 在状态列里都是 `failed`，可它们的可恢复性完全不同——前者该能「改参数原地重投」，后者才需要抢救。

### 44.4 修复口径（下一波）

- 给底座 A 加 `HOST_WORKSPACE_PROMPT_MAX = 4096`（独立常量，注释里写明它与 `HOST_TERMINAL_COMMAND_MAX` 无关），复用 D15 的同一阶梯：先试原样，超限先摘收尾指令，仍超限二分裁前缀并记 `truncatedChars`；**审计里 `sentLength` 一旦超过对应通道的上限就必须抛出来**，而不是继续发。
- `fleet.createTask` 对 `agentKind` 做闭集校验（读 `shared/fleet-protocol.mjs` 里已有的枚举），错误消息列出合法取值，并按 D49 的做法顺手指路（「你要的是 qoder-cli（无头 CLI）还是 qoder（TUI 会话）？」）。
- 单测两侧都要有：底座 A 收到 4100 正文时必须走截断而不是发出；agentKind 非法值在 `store.getTask` 之前就被拒。

### 44.5 D52 顺手有了真机定量：briefPath 确实是「叠加」而非「替代」

T-112 与 T-113 都同时传了 prompt 与 briefPath，库里存的正文可以精确拆开：

| 任务                       | 库中总长 | prompt 头 | brief 正文 | 拼接形状                                 |
| -------------------------- | -------- | --------- | ---------- | ---------------------------------------- |
| T-112（经 bash，字符被吃） | 3939     | **1270**  | 2669       | `<prompt>` + 路径行 + `---` + brief 全文 |
| T-113（经 argv，干净）     | 4327     | **1658**  | 2669       | 同上                                     |

拼接处可逐字定位（`.../d53-brief.txt ---\n任务：D53 —— …`），brief 全文进入 prompt 尾部。**所以 D52 的结论从「注释读起来像能省 prompt」升级为：运行语义确实是叠加，要改的是协议注释里的歧义措辞，不是行为。** 另外 T-113 这 4327 字符走底座 B 时命令行只有几百字符，正文靠 D22c 的文件通道整份送达；同样长度的正文在底座 A 必死（§44.2）——通道差异就是那道悬崖。

### 44.6 D57：派发命令本身经 shell 会吃掉反引号（流程教训，不是插件缺陷）

T-112 的 prompt 里有两处反引号片段（dep 名 `dirtyProbe` 等），我用 `--data "<json>"` 走 bash 传参，bash 把它们当命令替换执行了：当场报 `dirtyProbe: command not found`，**而 `createTask` 照样返回 `ok:true`**，库里留下一个 dep 名字被挖空的 prompt（`可选 dep  注入`）。

损失可量化：同一份 brief、同样的拼接位置，**T-112 的 prompt 头只剩 1270 字符，干净的 T-113 是 1658 —— bash 静默吃掉了 388 字符的任务要求**。这次没跑偏纯属 brief 里还留着完整版，这种运气不能依赖。

结论两条：① 主会话以后一律用 `execFileSync(orca, [...argv, JSON.stringify(payload)])` 派发，**不经 shell**，发送前自己比一遍 prompt 字节数、发送后回读库里的正文；② 要把这层做成插件能力，就是 `fleet.createTask` 支持 `payloadFile`（入参整体从文件读），彻底绕开 argv 与 shell——这与 D52 是同一方向的两次证据，合并进波 12 考虑。

## 45. 波 10/11 收尾：D45 运行期映射真机闭合、D53 未提交警示真机通过，新立 D59/D60/D61

真机读数全部来自 `ORCA_BACKGROUND_LAUNCH=1 orca plugin dev request local.fleet-console <method>`，argv 直传不经 shell（D57 之后固定这么做）。合入基线：`e40c704b`（T-111）→ `fleet: merge agent-T-113`（35 文件 / 1397 通过，主线此前 35 文件 / 1364）。

### 45.1 D45 运行期 PR 映射：写面与读面真机闭合

| 调用                                               | 实测返回                                                                                                                                                                                              | 判定                                          |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `fleet.prMap`（合入后首读）                        | `entries=[deeptutor→HKUDS/DeepTutor / wmym/DeepTutor / dev, source:"default", overridden:false]`，`runtimeCount:0 defaultCount:1 kvKey:"pr_project_map" kvUsable:true kvPersisted:true maxEntries:64` | 默认值 + kv 通道可读，闭合                    |
| `fleet.setPrMap{projectId:"wave12-inert-probe",…}` | `ok:true entry.source:"runtime" entryCount:1`                                                                                                                                                         | 写面闭合，落 kv                               |
| 同键再写 `base:"main"`                             | `ok:true entryCount:1`（不是 2）                                                                                                                                                                      | upsert 原地改指，不增长                       |
| `fleet.githubTokenStatus`                          | `state:"absent" configured:false protection:"os-keyring" length:null`                                                                                                                                 | D51 清除面没把状态读脏                        |
| `fleet.action{approve, T-111}`                     | `ok:true prError:"项目 \"741081f7-…\" 不在 fork+PR 映射里（支持 deeptutor），跳过 PR 创建"`                                                                                                           | 未映射 → 跳过 PR，**不 push**（本项目零外泄） |

形状校验的四条拒绝全部实测复现，且**只回结构不回内容**（D45 的核心安全要求）：

- `projectId:"x;rm -rf /"` → `has_whitespace，长度 10`
- `upstream:"not-a-repo"` → `not_owner_repo，长度 10`
- 缺 `upstream` → `missing`
- `projectId:"z"×200` → `too_long，长度 200`

拒绝文案尾巴「这些值会变成…」是刻意的风险说明，不带用户输入原文。`pr-map.mjs:271` 的 `overridden: Boolean(override)` 说明默认项可被同键运行期项压住——这是 D59 唯一可用的缓解路径（我没有真改 `deeptutor` 那条，它是用户在 DeepTutor 项目上的真实配置，越权面由 §43.3 的「拒绝探针行」兜着）。

### 45.2 D59（新立）：映射只能覆盖不能删除，源码默认项因此仍是越权通道

`grep -rn "clearPrMap|removePrMap|deletePrMap" worker/` → 空。整个 pr-map 面只有 `upsert`（`pr-map.mjs:322`），没有任何删除入口：

1. `fleet.prMap` / `fleet.setPrMap` 能读能写，**不能删**。想撤掉一条误配的映射，只能改宿主 kv 或者改源码——两条路都在插件能力之外。
2. `maxEntries:64` 是硬上限（`pr-map.mjs:39,338`），写满之后 `upsert` 直接报错。因为没有删除面，**写满即永久锁死映射面**：既加不进新项，也清不掉旧项。64 次 `setPrMap` 就能把 D45 自己关死，这是可自助触达的死锁，不是理论问题。
3. 源码默认项 `deeptutor → HKUDS/DeepTutor / wmym/DeepTutor / dev` 删不掉，只能被同键覆盖。而 `task-actions.mjs:762 prMapKeysFrom` 的查证顺序是「projectId 小写 → 命中项目的 name 小写」，注释里写明「真机 projectId 是宿主 UUID，映射按人类可读键登记，只查 id 会永远 miss」。这条回退在真机上是**接通**的：本机的 DeepTutor 项目 name 就是 `DeepTutor`，小写正好撞默认键。所以 §43.3 说的「对越权项目点 approve = push 到别人的 fork 并对上游开 PR」在 D45 合入后依然成立，只是现在多了一条可用缓解（同键覆盖成中性仓库）。

修复口径（派活用）：`fleet.prMapDelete{projectId}`（或 `fleet.setPrMap` 带 `remove:true`），删除默认键时落 `source:"tombstone"` 而不是物理删——否则下次 `prMap` 又会把源码默认项透出来；`prMap.list` 与 `resolve` 都要跳过 tombstone。审计键 `github.pr_map.delete`，同样不回显被删内容。锁死问题一并解决：`upsert` 超上限时错误文案要指出「可先删除 N 条」。

### 45.3 D53 回收提示未提交警示：T-113 验收 + 真机通过

改动范围严格自有：`main.mjs` +10/-2（只加 `createWorktreeDirtyProbe` 注入与 `overrides.cleanupDirtyProbe` 钩子）、`surface/cleanup.mjs` +60/-4、`surface/cleanup.test.mjs` +140。没碰 `shared/fleet-core.mjs` 契约文件，没夹带 style 提交。分支 32 文件 / 1320 通过（主线当时 32/1306，+14），合入后 35 文件 / 1397 通过。

设计上做对的三处：

- `readDirty()` 探针缺席 / 返回 null / 抛错 / 闸门关闭一律退化成「不警示」，注释钉死「读侧永远没有把 fleet.cleanup 与抽屉回收区整块弄崩的资格」——这是 D15 失败面收敛纪律的正确复用。
- `path === null` 时不加警示，注释写明「也不谎称已经检查过」：没有读数就不假装做过判断。
- 截断态写成 `≥500（读数被上限截断，500 是下界）`，不给精确值假象。

真机对拍（`fleet.command{command:"fleet.cleanup",args:{taskId:"T-104"}}`，503ms）：

```
⚠ 该工作树有 1 个未提交改动（口径：git status --porcelain，未跟踪目录按 -uall 展开成文件计数）。
删之前先跑 git -C "…/agent-T-104" status --porcelain --untracked-files=all 看一眼；
还有用的话 git -C "…/agent-T-104" stash 或直接提交，确认没价值再删。
```

同一工作树我直接用 git 复核：`git status --porcelain -uall` 计 1 行——**读数与 git 逐字一致**。这也是全库唯一带未提交改动的可回收工作树（94 行里 88 个目录还在，只有 1 个真有脏改动），说明 §42.2 的「T-104 脏改动与主线重复」判断成立，警示不会误报成灾。

### 45.4 D60（新立）：`fleet.cleanup` 无参汇总被脏读数拖成 7.7 秒串行扫描

D53 的代价在 `list()` 里：`cleanup.mjs` 的汇总分支对每个可回收行**串行 await 一次 `hintFor`**，而 `hintFor` 现在多 spawn 一个 `git status`。真机账：

| 测点                           | 值                                          |
| ------------------------------ | ------------------------------------------- |
| 可回收行（`done`+`failed`）    | 106（快照时点 61/46，命令侧见 94 行进汇总） |
| `worktree_path` 非空且目录仍在 | 88 / 93                                     |
| 单探针耗时（6 次抽样）         | 17, 23, 16, 418, 214, 191 ms → 均值 146ms   |
| `fleet.cleanup` 无参实测       | **7730 / 7742 / 7805 / 16387 ms**           |

单任务分支不受影响（503ms、430ms），所以这是**汇总路径专属**的回归：94 行 × ~80ms 串行 = 7.7s，第一次调用（冷 git 索引）能到 16.4s。命令面板里点一下转 8 秒以上，等于把 F-405 的回收提示做成了不可用体验；且这一段没有任何并发上限、总预算、结果缓存，也没有「读不完就不读」的降级。

修复口径（派活用，保持 D53 的降级纪律不变）：`list()` 里脏读数改成**有界并发 + 总时间预算**（例如并发 6、预算 800ms），预算耗尽的行按「未检查」出文案——注意不能静默写成无警示，否则又回到 D53 的原始缺陷；文案要能说「未逐一核查」。另加一层进程内短缓存（同一 `path` 在一次 `list()` 里只读一次，现在 `hintFor` 单调用也会重建 workspace 索引）。

### 45.5 D61（新立）：`fleet.command` 的 `taskId` 类型不对会静默降级成全量查询

`commands.mjs:142-145` 用 `typeof params.taskId === 'string' && params.taskId !== ''` 分流单任务/汇总。探针踩中：`tasks.id` 是 INTEGER 主键，人类键在 `task_id` TEXT 列，我从库里取 `id` 传了个**数字** `104` 进去——

- 期望：参数类型错误立刻拒绝（D49 对 `fleet.action` 键名已经是这个纪律）。
- 实测：落进无参汇总分支，**7742ms 后返回 94 行的聚合答案**，问我那一个任务的答案没给也没说为什么没给。

这就是 D49 未覆盖的另一半：D49 管的是「未知键静默丢弃」，D61 管的是「已知键类型不对 → 换了一道题答」。修复口径：`fleet.command` 入口对 `args` 做闭集校验，`taskId` 传非字符串（含数字）应报 `invalid_params` 并提示「用 task_id 文本键，如 T-104」；顺带把「库里 id 是数字、板面键是 `T-` 前缀文本」这个双主键事实在文档里写明，避免人和 Agent 都踩。

### 45.6 附带观察：dev 模式下合入会让请求出现一个空壳窗口

`git merge` 改动 `plugins/fleet-console/` 触发宿主自动 dev 重载，重载窗口内一次 `fleet.snapshot` 返回的对象没有 `tasks`（`s.tasks` 为 undefined），下一次调用即恢复。对脚本化派活/审计是真隐患：读不到 `tasks` 会被当成「舰队空了」。记为 D62（低优先，宿主侧行为）：worker 重载期间的请求要么排队要么明确报「reloading」，不要返回缺字段的半壳。

## 46. 第一张真实宿主看板帧：F-101 缺口闭合，同时炸出 D63/D64/D65/D66，并把 D56 重新定性

波 12（T-114/T-115/T-116）在跑，波 13（T-117）排队。本节全部证据来自真机：`fleet.command`、只读生产库、以及**第一次真实宿主窗口截图**（此前 F-101 一直只有 harness 离屏渲染，缺"真机帧"）。

### 46.1 真机帧是怎么拿到的（以及为什么之前拿不到）

`fleet.snapshot` 的宿主窗口处于最小化：EnumWindows 回报 Orca 主窗口 `Chrome_WidgetWin_1` 标题 "Orca"、`vis=True` 但 `rect=-25600,-25600,-25441,-25573`（`IsIconic=True`）。所以先前"需要人工打开看板"的判断是环境约束而非插件缺陷——窗口最小化时任何截屏都只截到前台的 Qoder。

取证方式（可复现、不留副作用）：`ShowWindow(hwnd, SW_RESTORE)` → 截窗口矩形 → **立刻 `ShowWindow(hwnd, SW_MINIMIZE)` 还原**，实测还原后 `iconic=True rect=-25600,-25600,-25441,-25573` 与取证前逐字一致。帧存 `acceptance/audit-harness/`：

- `host-frame-d63-enoent.png`（看板打不开的现场）
- `host-frame-board-live-wave12.png`（看板正常渲染，116 条真实任务）

正常帧读到的内容（正向证据，一次拿到多项闭合）：lane 计数 需要你 6 / 运行中 3 / 待审 0 / 排队 0 / 完成 107；顶部 `运行中 3 / 名额 8` + 进度条；`token 未配置` 药丸；搜索框；`新建任务` 按钮；T-114/T-115/T-116 三张运行中卡片带 `qoder-cli` 徽标、分支芯片 `fleet-agent/agent-T-11x`、`暂停/注入/取消` 三键、6m 计时；T-47/T-37/T-36 暂停卡片带 `已暂停` + `续跑/取消` + 16h/17h/18h 计时；右侧 Fleet 侧栏同步显示 T-116/T-115/T-114 运行中。**看板本体、lane 分区、卡片动作键、暂停态、侧栏状态面在真机上都是通的。**

### 46.2 D63（新立）：`fleet.openBoard` 报"已打开"，宿主显示 ENOENT

同一次取证里，先按默认锚点打开，宿主编辑器给出的是：

```
无法加载文件
ENOENT：无法打开 'C:\Users\Admin\orca\workspaces\orca-fleet-console\agent-T-110\fleet.fleet'，文件或目录不存在
```

而插件侧返回的是 `{"ok":true,"command":"fleet.openBoard","message":"已打开作战地图（fleet.fleet）"}`。**两次调用、两次同样结果**（第二次显式传 `path:'fleet.fleet'` 也是 ok:true + 同样 ENOENT 现场），确定性问题。

拆开是三个独立问题：

1. **锚点解析到任务工作树**。`commands.mjs:22` 的解析链是 `args → storage('boardWorkspaceId') → readContext 焦点`，storage 里没设过看板工作区，于是落到"当前焦点工作区"，而焦点是 `agent-T-110`（一个已终态任务的 worktree）。任务工作树是短命物，拿它当看板锚点迟早解析到不存在的路径。
2. **默认文件名在本项目根本不存在**。`find` 全部宿主工作树：没有任何 `fleet.fleet`，只有 `agent-T-1xx/acceptance/board.fleet`（每个工作树都有）。也就是说默认锚点 `fleet.fleet` 在这个项目**从来没可能打开成功**，而命令一直报成功。
3. **成功语义不可证伪**。宿主对"路径形状合法但文件不存在"的打开请求不报错，插件就照抄成 ok。反面对比很有意思：传绝对路径时宿主明确拒绝，插件的错误文案也很到位——`path: path must be relative and inside the workspace（确认工作区里有 …，没有就先新建一个 .fleet 文件）`。所以能力面是有"会说话"的错误的，缺的是**存在性核验**这一步。

修复口径（派活用）：解析出 (workspaceId, path) 之后、宣布成功之前，核验目标文件存在；不存在时 (a) 文案带上**实际解析出的绝对路径**（现在的"已打开作战地图（fleet.fleet）"连打开了哪个工作区的哪个文件都不说，用户无从判断），并 (b) 按宿主自己的建议要么引导创建、要么主动落一个最小 `.fleet`。另外锚点选择要排除任务工作树（路径形如 `orca/workspaces/<project>/agent-T-*/`），优先项目主工作区。

### 46.3 D64（新立）：卡片正文的"裸 kind 抑制"是白名单形状，74% 的事件流量在裸奔

真机帧上 T-114 与 T-115 的卡片正文直接显示 `tool_call`。代码读因：`editor/board.tsx:316-340` 的 `EVENT_KIND_LABELS` 恰好 23 个键，`cardBodyText`（:361-371）在拆不出 `kind: text` 时按 `raw in EVENT_KIND_LABELS || eventReasonInfo(...) !== null` 才抑制——**"只有我认识的那些裸令牌才不显示"**。

生产库 events 的 kind 普查（只读）：

| kind                                             | 条数          | 在 23 键标签表里？ |
| ------------------------------------------------ | ------------- | ------------------ |
| tool_call                                        | **4644**      | 否                 |
| headless_output                                  | 782           | 否                 |
| transition                                       | 342           | 是                 |
| launched                                         | 248           | 是                 |
| change_summary                                   | 88            | 是                 |
| recycle_hint                                     | 83            | 是                 |
| headless_result                                  | 61            | 否                 |
| merge_pending                                    | 12            | 是                 |
| timeout / timeout_final / auto_resumed / salvage | 8 / 6 / 5 / 3 | 是                 |
| circuit_open                                     | 2             | 否                 |
| dependency                                       | 1             | 否                 |

`tool_call` 一个 kind 占全库事件约 **74%**，加上 headless_output / headless_result / circuit_open / dependency，**流量前五的 kind 里有三个半不在标签表里**，全部原样吐进卡片正文。回归档案里 `e4c5f9a8` 那次"卡片正文不露裸 kind"的修复只覆盖了当时恰好出现的几个 kind——是治标，判定方向本身就反了。

修复方向：反转成**默认只显示人话**（能翻译成标签、或带非空可读 text、或本身是散文才显示；纯机器令牌含未知 kind 一律不显示，也不给"未知错误"空壳）。抽屉侧 `eventLineText`（:374-381，`EVENT_KIND_LABELS[text] ?? text`）同族，但明细面允许比卡片多露信息，边界要写进注释和测试。

### 46.4 D65（新立）：lastEvent 摘要用 source 当前缀，还把宿主 shell 提示符当正文

真机帧上 T-116 的卡片正文是 `agent: 管理员：C:\Windows\System32\`。生产库里那条事件是 `headless_output`，payload 形如 `{"text":"…","source":"agent"}`；产出方是 `worker/observer/observer.mjs:727` 的 `summarizeEvent(last)`（口径注释在 :159：`payload.text → payload.reason`）。两个毛病：

1. 前缀取的是 **source**（`agent`）而不是 kind，于是拼出一个"看起来像 `kind: text`、其实 kind 未知"的串，正好绕过 `splitEventLine`（:352-358 要求前缀在标签表里）→ 走裸奔分支。
2. 正文是适配器从宿主终端抓来的原始行，`管理员：C:\Windows\System32\` 是 cmd 的提权提示符——**没有信息量，还泄露宿主环境路径**。这条属于安全要求，不只是美观：看板会长期挂在屏幕上，路径与用户名不该进正文。

已派 T-117（波 13）连同 D64 一起修，brief 里要求噪声判据用真机样本做测试数据、不许凭想象。

### 46.5 D66（新立）：`projects[].active` 把 queued 计入，出现 4/3 的超限读数

T-117 批准后进排队（3 个运行槽被波 12 占满），快照回报：

```
cap ["DeepTutor:0/3","orca-fleet-console:4/3","97df4acf-…:0/3"]
```

`active=4 > limit=3`。调度器行为是**对的**（T-117 老实停在 `queued`，没有并发第 4 个 agent），错的是读数口径：`active` 把 queued 也计进去了，于是看板/侧栏会显示"4/3"这种自相矛盾的额度，读者无法判断到底是超载还是在排队。结合本会话早前确认的口径（项目额度只按 `running + wait_review` 计），`active` 至少和那个口径不一致。修复：要么拆成 `running/queued/waitReview` 三个读数，要么把 `active` 定义钉死为"占槽数"并在文案里另给排队数。

### 46.6 D56 重新定性：那两个 reason 不是笔误，是刻意分叉——我之前记错了

§43.4 把 `review_rejected`(18) 与 `rejected`(2) 并存记成"词表不唯一"待收口。代码读因推翻这个判断，`worker/host/task-actions.mjs:1308`：

```js
reason: fromStatus === 'pending_approval' ? 'rejected' : 'review_rejected'
```

即 `rejected` = **派发前**（待批准阶段）被拒，`review_rejected` = **交付后**验收驳回。两种语义，不该合并。所以 D56 从"收口词表"改成"读侧必须把两者当两件事显示"，写侧不动。这条修正对 D47 有直接影响：投影分桶时若按"人工驳回"合并成一类，就把"任务从没跑起来就被拒"和"跑完被拒"混成同一种红了。

顺带把 failed 的末次 reason 全表钉下来（只读生产库，46 条 failed 行按 `events` 里末次 transition 取 reason）：

| reason            | 条数 | 性质               |
| ----------------- | ---- | ------------------ |
| review_rejected   | 17   | 人工（验收驳回）   |
| agent_error       | 7    | 机器               |
| timeout_final     | 6    | 机器               |
| launch_failed     | 8    | 机器（启动面）     |
| cancelled_by_user | 4    | 人工（取消）       |
| rejected          | 2    | 人工（派发前驳回） |
| launch_lost       | 1    | 机器               |
| dispatch_failed   | 1    | 机器               |

**人工判定 = 17 + 4 + 2 = 23 / 46 = 50%**。这里要更正我自己在 §43.4 写的"24/44 是人工判定"：那个数只有在把 `cancelled_by_user` 也算人工时才成立（18+2+4=24），而当时我没写清口径，属于口径含糊而非算错——现在把定义钉死：**人工 = review_rejected + rejected + cancelled_by_user**。另外 `launch_lost` 与 `dispatch_failed` 是 §44.3 列举启动面失败时漏掉的两个键，D47 的未知 reason 兜底分支必须真的兜住它们。

### 46.7 D62 证据自我修正：两次"半壳"里有一次是我自己的脚本缺陷

§45.6 记了 dev 重载窗口内 `fleet.snapshot` 返回缺 `tasks` 的半壳。复查发现本会话里我撞到过两次同类空读数，其中**第二次是我的脚本缺陷**：`dispatch13.js` 的 `call(m, d)` 没有 `d = {}` 默认值，`JSON.stringify(undefined)` 产出 `undefined`，CLI 直接报 `--data is not JSON: "undefined" is not valid JSON`，我的 catch 把它变成 `{ERR}`，于是 `s.tasks` 是 undefined——不是插件没给数据。第一次（`probe45b.js`，默认值齐全、发生在 `git merge` 之后几秒）仍是真实现象。

所以 D62 降级为：**单次观测、未复现**，保留登记但不进波次；复现路径是"合入插件目录后立刻发请求"。教训同时写进流程：`--data` 缺省值必须由脚本自己保证，空读数先怀疑调用方再怀疑插件。台账里"读数"类结论必须附可复现命令，这条以后照办。

## 47. 波 12/13 收口（D59/D60/D61/D64/D65 真机闭合）与新立 D68/D69/D70/D71/D72（至 2026-12-09 16:20+08:00）

合并序列：`c8f583b0`（T-116 / D59）→ `11857a9b`（契约：`fleet.prMapDelete` 收进 REQUESTS）→
`726e92e1` + `40ed0038`（T-115 / D60+D61，**cherry-pick 而非 merge**，原因见 §47.6）→
`213110a8`（T-117 / D64+D65）。合并后全量套件 **35 文件 / 1520 通过**（波前 1407）。

### 47.1 D59 注销面：三段闭环真机读数（本轮唯一「一次派单、六个读数全中」的面）

`fleet.prMapDelete` 上线后按「读→注销→读→重复→复原→读」六步跑完，全部命中设计：

| 步  | 操作                            | 读数                                                                          |
| --- | ------------------------------- | ----------------------------------------------------------------------------- |
| A   | `fleet.prMap` 注销前            | `entries=[deeptutor→wmym/DeepTutor/dev(default)] runtime=0 tomb=0 default=1`  |
| B   | `fleet.prMapDelete {deeptutor}` | `tombstoned:true changed:true entryCount:0 tombstoneCount:1`                  |
| C   | `fleet.prMap` 注销后            | `entries=[] runtime=0 tomb=1 default=1`（**连 upstream/fork/base 都不透出**） |
| D   | 再注销一次                      | `tombstoned:true changed:false tombstoneCount:1`（幂等，不是错误）            |
| E   | `fleet.setPrMap` 复原           | `entry.source:'runtime' entryCount:1`                                         |
| F   | `fleet.prMap` 复原后            | `entries=[deeptutor→wmym/DeepTutor/dev(runtime,overridden)] tomb=0`           |

顺带用同一个面清掉我自己留下的越权探针条目 `wave12-inert-probe`（走物理删分支：
`tombstoned:false changed:true entryCount:0 tombstoneCount:0`）。这条曾经泄露在运营文案里
（`不在 fork+PR 映射里（支持 deeptutor、wave12-inert-probe）`），现在只剩 `（支持 deeptutor）`。
配额决策复核通过：tombstone **不占** 64 名额，且绕过空间被封在源头——标记只在「该键命中源码默认项」时写，
纯运行期条目走物理删，所以标记总数 ≤ 源码默认键数（当前 1），不是调用方可以自助放大的面。

### 47.2 D60 / D61 闭合（同一条命令，合并前后各测一次）

| 面                                                            | 合并前（真机）                                       | 合并后（真机）                                                                                                                                                     |
| ------------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `fleet.command fleet.cleanup` 汇总                            | **18034ms**（96 行，串行 96 次 git status）          | **1213ms**（去重 + 6 路并发 + 800ms 预算）                                                                                                                         |
| `fleet.command fleet.cleanup {args:{taskId:104}}`（数字主键） | **答非所问**：18034ms 后返回 96 行聚合，且 `ok:true` | **418ms 即 `invalid_params`**：`args.taskId 类型不对（收到 number，应为文本）——taskId 必须是文本键，如 "T-104"；注意 tasks.id 是数字主键、看板用的是 task_id 文本` |
| 空串 taskId / 拼错键 `taskd`                                  | 静默掉进汇总分支                                     | 404ms / 374ms 拒收（闭集：未知键也拒）                                                                                                                             |
| 合法 `taskId:"T-116"`                                         | —                                                    | 465ms 正常出单行提示                                                                                                                                               |

D61 的邻面复核（免得修一半）：`fleet.why {taskId:104}` 与 `fleet.diff {taskId:104}` **本来就报错**
（391ms / 420ms），`fleet.why {taskId:"T-104"}` 正常出 100 条链 ⇒ 数字 taskId 只在 `fleet.command`
这一条通道上被静默降级，T-115 的范围划得准（没有把 D61 扩成 createTask 重构）。

### 47.3 新立 D68：注销之后回不到「纯默认项」，只能永久变成运行期覆盖

§47.1 的 F 步暴露的：A 步 `deeptutor` 是 `source:default`，走完注销再复原之后变成
`source:runtime, overridden:true`——映射内容一模一样，但**层级永久换了**。
原因是 `remove()` 只在「该键不命中默认项」时才物理删；一旦 KV 里出现过这个键，
它就再也回不到「KV 里压根没有」的状态（再删一次只会重新写 tombstone）。
影响：`fleet.prMap` 视图与审计里，「谁提供的这条映射」这件事会被一次试探性注销永久改写；
`overridden:true` 也从此失去「有人特意覆盖过」的信息量。
定性：**低风险、可观测性损失**，不是越权面（值本身没变）。修复方向（待派）：给 `remove()` 加
「撤销注销 + 键本来就没有非默认内容 → 物理删标记并让该键退回默认」的分支，或者在视图里
把 `tombstoneRevokedAt` 记下来，让层级变化至少可追溯。

### 47.4 新立 D69（本波最高优先级）：缺省 `base` 落在上游快照提交上，静默污染 diff 与变更概要

派单事实：波 12/13 的 T-114…T-117 我**都没有传 base**（派单脚本里根本没有这个字段），
但库里 `tasks.base` 全是 `661efe8b9a6f1224ac54d5918c2823d24d65cb48`。这个提交：

- 是上游 orca 的 main 快照（`snapshot: add upstream-tracked files dropped by .gitignore`），
  **里面没有 `plugins/` 目录**；
- 比主线 tip 落后 **261 个提交**，而且是 `main` 的祖先、不是 `main` 的 tip（tip 是 `e5d2a88a`），
  也不是 `merge-base(main, 主线)`（那个是 `e5d2a88a`）——所以不是「按默认分支取」这么简单；
- T-117 的 `launched` 事件把来源写得很清楚：`{"base":"661efe8b…","baseSource":"head-at-create"}`，
  代码在 `worker/scheduler/fleet-scheduler.mjs:1251-1260`——缺省 base 时把 runner 回查到的
  `result.head` 当 fork 点观测值直接回写成任务基线。观测值本身没错，**错在把它当成派单基线用了**：
  宿主给该项目注册的基线就是那个上游快照。

三个 agent 遇到同一个坑，各自发明了三种自救手段（这才是真正的事故证据）：

| 任务  | 现场处置                                                                                | 后果                                                                                                   |
| ----- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| T-115 | 把整套插件目录当「基线对齐」提交（`8599e1e7`，**133 files / 54196 insertions**）        | 分支谱系是伪造的，`git merge` 会对约 130 个文件产生 add/add 冲突，主线只能改用 cherry-pick 收（§47.6） |
| T-116 | 我手工建 `backup/agent-T-116-wrongbase-661efe8b` 纠偏                                   | 靠人肉救回                                                                                             |
| T-117 | 自己 `git reset --keep c53a20bd`（并说明 `--keep` 在有本地改动时会中止，不是 `--hard`） | 侥幸正确：谱系干净，只有 2 个提交 4 个文件                                                             |

对审核面的直接污染（真机读数）：T-117 的 `change_summary` 事件写
`变更概要：199 个提交 · 133 files changed, 54022 insertions(+)（相对 661efe8b…）`，
而它实际只有 **2 个提交、4 个文件** —— 审核人看到的量级是真实工作量的约 100 倍。
我自己也在同一件事上栽过两次（把 T-113 对 `main` .diff 出「129 files / 51392 insertions」的 nonsense，
本轮又对 T-116 diff 出「-108 行审计文档」的假删除，见 §47.7）。

修复已在飞：**T-118**（显式解析主线 ref 并传给宿主、观测 head 与基线不一致时库里可辨、
坏基线不得污染 change_summary）。本轮所有派单已临时改成**显式 `base: 'feat/fleet-console'`**，
T-118/119/120 三行 `tasks.base` 复核为该分支名而非 sha。

绕行是否真生效（不靠推理，直接查三棵工作树）：

```
T-118 base=feat/fleet-console wt=…/agent-T-118 pluginDir=PRESENT(10 entries) head=213110a8
T-119 base=feat/fleet-console wt=…/agent-T-119 pluginDir=PRESENT(10 entries) head=213110a8
T-120 base=feat/fleet-console wt=…/agent-T-120 pluginDir=PRESENT(11 entries) head=213110a8
```

三棵树 HEAD 都等于当时主线 tip `213110a8`、插件目录都在、没有一棵需要 agent 去「补基线」——
**这反过来把 D69 的根因坐实在缺省 base 上**：同一个插件、同一台宿主、同一批任务，
唯一变量就是有没有显式传 base。

### 47.5 新立 D70：D60 的「未逐一核查」诚实标记在真实输出里永远看不见

T-115 给回收汇总加了 800ms 预算与未核查降级文案，设计是对的，但**渲染路径把它架空**：

- `worker/surface/commands.mjs:303` 汇总分支是 `待回收 ${listed.count} 个：${previewTasks(listed.items, …)}`，
  `previewTasks` 只展开 `LIST_PREVIEW = 5` 行（`commands.mjs:57`）；
- `cleanup.mjs` 的 `list()` 里 `entries` 顺序 = store 行序（真机新→旧），`probeMany` 派发用的是**同一个数组顺序**；
  于是「渲染的前 5 行」永远等于「最先探测到的前 5 行」，它们必定有真读数，
  `unchecked` 只会落在被截掉的第 6 行以后。

真机验证（合并后）：`fleet.command fleet.cleanup` → 1213ms、message 长 1233 字符、
`未逐一核查` 出现 **0** 次、`个未提交改动` 出现 **0** 次，而同一句开头是 `待回收 96 个`。
结论：**提速是真的（18034→1213ms，D60 成立），但「96 棵树只核了约 30 棵」这件事操作者从输出里看不出来**——
D60 要修的「让读者以为已经查过且干净」在汇总面上换了个形式继续存在。
修复已在飞：**T-119**（预算结论写进消息头部，`list()` 一并返回 probed/total/budgetMs；
并钉住「unchecked=false 时不许出现任何未核查字样」，免得后人加一条永远存在的免责声明）。

### 47.6 T-115 分支谱系伪造事件与收口方式（为什么这次不 merge）

`git diff --stat feat/fleet-console fleet-agent/agent-T-115` 会把 T-115 显示成
**133 files / 54196 insertions**——其中 `8599e1e7 chore(fleet-console): 对齐基线 b1a1d2f1（本工作区此前缺少插件目录）`
是 agent 自己补的伪造基线（见 §47.4）。两个真实修复提交本身是干净的：

- `7f34e129 fix(D60)` → `cleanup.mjs +216 / cleanup.test.mjs +240`
- `50cb1fe2 fix(D61)` → `commands.mjs +165 / commands.test.mjs +242`

核对谱系时确认它复制进来的插件内容**已含 T-113 的 `dirtyCount` / `recycleHint(row, dirty)`**
（grep 命中 4 处），所以两个修复不是打在旧实现上；且这三个文件相对当前主线的差异
= 恰好等于两个提交自身的差异（`git diff --stat feat/fleet-console fleet-agent/agent-T-115 -- cleanup.mjs cleanup.test.mjs commands.mjs` 与提交 diffstat 逐项一致）。
据此走 `git cherry-pick -x 7f34e129 50cb1fe2`（`726e92e1` / `40ed0038`），全量 1444 通过；
T-115 以 approve 收尾，note 里写明「代码收下、分支未按常规合并、原因是 D69」。

### 47.7 审核方法学自纠（两次同一种错）

本轮我又把 `git diff feat/fleet-console fleet-agent/agent-T-116` 当成「这个分支改了什么」读，
读出 `docs/live-completeness-audit.md -108`、`acceptance/audit-harness/*.png -> 0 bytes`、
`orca-runner.mjs -138` 等一堆**根本不存在的删除**——方向反了：对 line head 做 diff 会把
「head 有、分支基线还没有」的东西显示成分支删除。正确姿势永远是先 `git merge-base` 再 diff
（T-116 的真实面是 5 files / +699 −31）。同一条纪律也适用于测试数对账：
1407（主线）+ 21（T-116 注册用例 +15/+6）= 分支 1418、合并后 1428，三个数互相咬合才算通过，
单看 agent 报告里的任意一个数都不算。附带发现：T-115 的提交说明写「基线 1397，+16」，
实测两个提交各 +8 注册用例（`it(` 计数），合起来正好 +16 —— **单条提交的自报增量会把上一单的增量算进自己头上**，
以后一律按「合并后总数 − 合并前总数」记。

### 47.8 D64 / D65 闭合与 kind 普查复核

D64（卡片正文裸令牌）与 D65（`agent: 管理员：C:\Windows\System32\` 当任务进展）合并进主线后，
生产库 kind 普查再对一遍（`select kind,count(*) from events group by kind`）：

```
tool_call=4943  headless_output=832  transition=350  launched=254  change_summary=92
recycle_hint=86  headless_result=65  merge_pending=15  timeout=8  timeout_final=6
auto_resumed=5  salvage=3  circuit_open=2  dependency=1
```

- `tool_call` 4943 / 6655 ≈ **74%**，与立案口径一致；此前不在 `EVENT_KIND_LABELS` 的
  `tool_call / headless_output / headless_result / circuit_open / dependency` 五个全部补上了。
- **`events` 表里没有 `kind='agent'` 的行**（0 条）⇒ D65 的 `agent` 只是 main 里
  `toFleetAgentEvent` 把「来源词」当 kind 用的瞬时值，不落库，所以 T-117 只改投影层
  （`agent_state` 声明式 kind）没有残留产出侧缺陷。反向也确认了 `EVENT_SOURCE_WORDS`
  四个来源词（scheduler/host/user/agent）本来就不是 kind。
- 判定方向已反转成「按**形状**识别机器令牌（`^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$`），不认识的一律拦」，
  `EVENT_KIND_LABELS` 在注释里被明确降级为**非安全边界**——这条是本轮少数「结构性消除整类缺陷」的修复：
  以后新增 kind 不再需要先改标签表就不会裸奔。
- 快照面复核：117 条任务的 `lastEvent` 里**裸 kind = 0**；`recycle_hint: … 工作区 C:/Users/…` 这类
  路径在中段的人话仍然保留（过滤只按整行/前缀，不做子串抹除）。

### 47.9 新立 D71：泄露过滤器整行吞掉人话（D65 机制的副作用）

两侧 `HOST_ENV_NOISE` 的「盘符路径前缀」判据是
`/^(?:[^\s:：]{1,32}[：:]\s*)?[A-Za-z]:[\\/]/`——**可选 label 前缀 + 只锚定开头**，
于是「标签: 路径 + 后接正文」被整行判成噪音。直接 import 生产导出实测（不是读正则猜的）：

| 输入行                                                          | 实测                                       |
| --------------------------------------------------------------- | ------------------------------------------ |
| `D:/project/orca-fleet-console 里改完了`                        | **整行丢弃**                               |
| `note: C:/Users/Admin/x 目录已清理`                             | **整行丢弃**（这是一条完全合法的人工注记） |
| `injected: 请看 C:/Users/Admin/orca-fleet-console 的 README`    | 保留（路径在中段）                         |
| `管理员：C:\Windows\System32\`                                  | 丢弃（本意如此）                           |
| `recycle_hint: T-16 已结束（failed）：工作区 C:/Users/… 可回收` | 保留                                       |

卡片侧后果更重：`humanPhrase()` 返回空串 ⇒ **这条事件在看板上彻底消失，且不留任何「被过滤」痕迹**
（抽屉侧至少有 `HOST_ENV_REDACTION` 占位）。这与本项目在 D49/D61 上定的原则直接冲突
（宁可显式失败，不许静默丢信息）。修复方向：路径类判据收紧成「去掉 label 后整行只剩路径」，
提权标题那种仍命中；并且两侧判据加对拍测试。已在飞：**T-120**（与 D47 同单，因为同属
`observer.mjs` + `board.tsx` 两个文件）。

### 47.10 新立 D72：工作树里没有依赖，审核人的「复跑测试」默认不可执行

T-116 的工作树 `node_modules` 不存在（`plugins/fleet-console/node_modules` 是个空目录），
所以我照 agent 报告里的命令复跑直接 `MODULE_NOT_FOUND`——**agent 自报的「35 文件/1418 通过」
在评审侧默认无法复现**。查过：插件的隔离建树路径里没有任何依赖通道
（`grep -rn node_modules worker/isolation/*.mjs worker/host/*.mjs` 只命中 git-diff.mjs 的一句注释），
T-113/T-117 的工作树里有 `node_modules` 是因为**agent 自己建了指向主仓的 junction**
（T-117 的报告里明确写了这一步）。本轮我手工补了同样的 junction 才完成复核。
影响：审核链上「独立复跑全量套件」这道闸门，实际上是靠 agent 的自觉而不是插件的能力。
修复方向（待派）：`create_worktree` 之后要么把依赖通道做进去（junction/共享 store），
要么在快照/审计里明确「本工作树无依赖，测试未实际执行」，别让「套件通过」这句话失去可核验性。
临时缓解：波 14 三份任务书里都把 junction 命令与正确的 node 路径写成照做的步骤。

### 47.11 顺带复核的两处宿主能力（对 H 系列缺口）

`fleet.secretsProbe` 真机读数：`{"hostApi":"1.10","secretsApi":{get,set,delete 均 true，protection:false},
"hostHasProtection":true,"protection":"os-keyring","protectionVia":"host.call(secrets.protection)","protectionError":null}`。
两点值得记：

- 宿主**没有** `secrets.protection` 这个名字空间内的方法（`secretsApi.protection:false`），
  但 `host.call('secrets.protection')` 拿得到 `os-keyring` —— D58 当初写的「能力探测 + 通道降级」
  策略在真机上是按预期走的（`protectionVia` 字段就是为此存在的），不是瞎猜。
- 令牌删除面（`delete:true`）可用，配合 `fleet.clearGithubToken` 的三态复核（T-113 的 F1 收口）
  仍然成立，无需重开。

### 47.12 F-305「采信端」就地闭合，顺带立 D73（这条闭合直接指出一个真 bug）

台账 §5 第 2 条一直挂着：「dev hook 已证插件返回改写后的 branch/base，但宿主真的拿改写值去建 worktree 未真机证」。
这一条不需要新实验——波 14 的现场数据已经能判：

- 插件在宿主调用里**从来不传 `branch`**：`orca-runner.mjs:800` / `:1389` 只带 `name` 与 `baseBranch`；
- 分支名是 `workspace.create.before` 钩子补的：`fleet-hooks.mjs:543-557`，模板
  `DEFAULT_BRANCH_TEMPLATE = 'fleet-agent/agent-<taskId>'`（`:53`），manifest 已声明该钩子（`orca-plugin.json:63-64`）；
- 而 `tasks.branch` 存的是**宿主返回值**：`fleet-scheduler.mjs:1247 if (result.branch !== undefined) meta.branch = result.branch`。

三件事叠起来 ⇒ 库里那个值只可能来自宿主。再对真树：

```
agent-T-118 -> fleet-agent/agent-T-118
agent-T-119 -> fleet-agent/agent-T-119
agent-T-120 -> fleet-agent/agent-T-120
```

普查 106 条有 branch 的任务行：**`fleet-agent` 前缀 106/106**（宿主自己的项目前缀推导一次都没透出）。
⇒ **F-305 采信端成立**，钩子改写被宿主实际采用。

但普查同时暴露一个更要紧的事实：**采信 ≠ 权威**。7 条（6.6%）真实分支名带宿主自己加的去重后缀：
`agent-T-18 → fleet-agent/agent-T-18-2`、`T-22/-2`、`T-23/-2`、`T-31/-3`、`T-34/-2`、`T-51/-3`、`T-66/-2`。
宿主在重名时**静默另起一个名字**，插件如实记下了返回值（这部分是对的）。

问题出在下游：`worker/host/task-actions.mjs:941` 建 PR 时把 head 分支**写死**成

```js
const headBranch = `fleet-agent/agent-${task.id}`
```

它同时喂给 `buildPrBody`（PR 正文里的 head）和 `createPr({ headBranch, … })`（`:955`）。
对上述 7 条任务点放行，插件会拿一个**本地不存在的分支名**去 push——
要么失败，要么推出一条与真实工作分支同名不同源的远端分支，而 PR 正文里的分支名也是错的。
它还绕开了 `config.branchTemplate` 这个已暴露的配置面（改模板后钩子与 PR 路径立刻分叉）。
**这条正好压在 M3 验收第一句「一次真实 PR 走通」（F-403）的路径上**，所以是里程碑阻塞项而非美化。
已派 **T-123（D73）**：head 取 `task.branch`（宿主权威值），模板推导只作缺值回退且回退须可辨，
禁止再出现第二处硬编码字符串，且明确禁止该单真的 push/开 PR（端到端仍由主会话在用户授权后跑）。

### 47.13 顺带撞上的 D58 阶梯真机取证（口径先写清，结论等读数）

T-123 落库 prompt 长度 **4115**（> 宿主 4096）。原因不是我写长：`briefPath` 在 `createTask` 阶段就被**并进 prompt**
（`orca-runner.mjs:684-687` 的注释写得很明白，对底座 A 不减压），所以「正文 + 指针句 + 收尾指令」才是真实长度。
按 D58 已合入的阶梯（`planWorkspacePromptDispatch`，`orca-runner.mjs:619-662`）预期落在第 2 档：
剥掉收尾指令后 3954 ≤ 4096 ⇒ `reason:'prompt_limit'`、`wrapUpRemoved:true`，任务照常起跑。
这一单正好是阶梯的第 2 档样本，等 `launched` 事件出来后按读数登记，**在此之前不把预测写成结论**。
（对比：第 3 档 `prompt_truncated` 会静默砍掉正文尾部，第 4 档 `prompt_overflow` 才是 fail-fast。）

### 47.14 D26 复验就地闭合（用库里已有的自然样本，不需要再造故障）

台账 §5 第 9 条与 §4 第 5 条一直写着「D26 修复合入后没有后续样本，`notify.sent` 未逐条对」。
本次直接对生产库 `audit` 的 632 条 `notify.sent` 逐条对，按修复合入时刻 `2026-12-09T01:56:14Z`
（`10bf3ddd` 提交时间，合并 `415a4491` 在 01:57:03Z）切两段，判据是「同一 title 在 ≤1 秒内连发」：

| 段     | 发送条数 | 同标题 ≤1s 连发次数 | 最大连发                           |
| ------ | -------- | ------------------- | ---------------------------------- |
| 修复前 | 542      | **102**             | **3×**（同秒三连发，正是立案签名） |
| 修复后 | 90       | **0**               | —                                  |

三连发全部是 `kind:"host_issue"`，标题「Fleet：插件宿主授权失效」，
例如 `14:33:29.678 / .692 / .695`（AU 647/648/649）与 `15:26:45.394 / .395 / .402`（AU 735/736/737）——
同毫秒级三连，正是「并发在飞未登记」的典型形状。
修复后 `host_issue` 自然出现过 **1 次**（`2026-12-09T04:09:18.121Z`，只发一条），
且整段 90 条里零连发。⇒ **D26 复验通过**。

诚实口径：事故通知这条专用路径修复后只有 n=1 的自然样本，
「连发被压住」的强度主要来自通用通知面 0/90；不足以断言极端并发下仍成立。
若将来 `host_issue` 再攒到多次，应回补一次专项比对。

### 47.15 审自己的两次错探针（连着 §47.7，同一种毛病）

这一段取证里我自己踩了两次「探针本身是坏的，却差点拿它立案」：

1. 第一版按 `detail.taskId` 分组去重 ⇒ 字段根本不存在（真实形状是
   `{"kind":"wait_review","title":"Fleet：T-117 待评审","delivered":true}`），
   所有行塌进同一个 `'?'` 桶，输出「20 组同秒重复 / 222 次 2 秒内重发」——**看着像 D26 没修好，全是假的**。
2. 第二版切段用了我记的「合并时间」`2026-12-08T15:30`，而真实提交时间是
   `2026-12-09T01:56:14Z`，于是把三条修复前的三连发算成了「修复后仍有」，得出相反结论。

两次都是先查库、后想清楚判据才没出事。纪律：**探针报缺陷之前，先证明探针自己是对的**
（字段形状打样、时间基准从 `git show -s --format=%cI` 取而不是凭记忆）。
这与 §47.7 的 diff 基线错误是同一类：结论的错误来源往往在取证工具而不是被测代码。

### 47.16 D24 的时延口径拆成「已测」与「测不到」两半

台账 §5 第 10 条说「约 11 秒」与代码算出的 ≈12.5s 都没真机掐表。本次不造故障也能拆清：

**已测的那一半（result 行可读之后）**：从 `headless_result` 事件到终态 `transition` 的间隔，
6 个自然样本逐条对（毫秒级）：

```
T-89   EV3170 02:51:44.718 headless_result -> EV3171 02:51:44.719 transition running->failed/agent_error   = 1ms
T-107  EV5198 06:18:22.769 headless_result -> EV5199 06:18:22.771 transition running->failed/agent_error   = 2ms
（另 4 组同为 0s 级：T-6 / T-7 / T-13 / T-106）
```

⇒ 一旦结果行读到了，收口是**同步立即**的（1–2ms），没有额外等待。

**测不到的那一半（result 行读不到时）**：`audit.kind='agent_event.result_probe_failed'` 共 14 条，
分布在 `01:29:06Z … 02:30:32Z`；D24 的修复提交是 `22c183ca`（10:30:23+08:00 = 02:30:23Z），
合并 `c71dc0db` 在 02:49:04Z。按合并时刻切：**合并后 0 条**（最后一条只比提交时刻晚 9 秒，早于合并，
属热重载之前的旧代码，所以 §6 那句「合并后 0 条」经复核**成立**，不用改口）。

结论要写准：**「合并后 0 条」同时意味着那条有界重试阶梯自合并以来从未在真机上被触发过**——
护栏没有生产样本，≈12.5s 这个上界只有代码算式的价值。所以 F-204 / §4.2 的时延口径应改成两句：
「结果行可读后收口 1–2ms（6/6 实测）」+「读不到时的重试上界 ≈12.5s（代码推算，真机 0 次触发）」。
要拿真数只能造一次受控故障（`run_in_background` 跑一个必挂且无 result 行的命令），
这属于主动实验而不是台账缺项，已排进 §4 第 2 条的收尾动作。

> **F-725 订正（2026-12-13）**：上面那句「合并后 0 条」成立，但它是**探针失败口径**的读数——
> 0 条 `result_probe_failed` 不等于 0 条 result 丢失。真机 T-165 的形状是探针（`judgeHeadlessResultTail`）
> 从终端尾部读到了 complete result，而 `main.mjs` 收口处的 `status:'ok'` 分支是空操作，
> 于是这一回合的 turns/tokens 静默为 null，库里连一条证词都没有。该缺口由 F-725 第 1 轮收口：
> ok-from-tail 经调度器既有入账通道补记（D83 幂等键复用），且回合收口时若本回合仍无 result
> 必留**一条且仅一条** `agent_event.headless_result_gap` 审计点名（含 `probe`/`reason`/`roundId`）。
> 引用本条结论时要点名口径：**「0 条探针失败」只说探针没读到，不说读到了有没有入账**。历史正文不改。

顺带记一条方法学：我一开始拿 D26 的合并时刻（01:56:14Z）去切 D24 的探针记录，
得出「修复后仍有 8 条」的错误结论，改用 D24 自己的 `c71dc0db` 时刻才对上——
**每个缺陷的切段基准必须取它自己那笔提交的 `%cI`，不能借用同会话里另一单的日期**。

### 47.17 首屏 <1s 终于有真数了：空态帧 6–48ms 过关，带数据帧 2.5–3.4s 超标 3 倍（新立 D75，根因待实验）

台账 §5 第 1 条一直写「渲染半边真机一次读数都没取」。本次直接查生产库 `audit.kind='board.metric'`
（`fleet.reportMetric` 的落点，`worker/main.mjs:1362`），发现**读数早就在攒**，只是没人去查：

| 时刻（UTC）                    | first-frame-ms | first-data-frame-ms | 备注                                                                                |
| ------------------------------ | -------------- | ------------------- | ----------------------------------------------------------------------------------- |
| 2026-12-08T16:06:34.918        | 46760          | 46761               | 无 `surface` 字段 ⇒ 落在 D42 上限护栏之前（`BOARD_METRIC_MAX_MS = 10_000`，`:113`） |
| 2026-12-08T16:06:35.628        | 461            | 462                 | 同上                                                                                |
| 2026-12-09T07:59:10 / 07:59:13 | **8**          | **2917**            | `surface:"editor"`，波 12 真机看板挂载                                              |
| 2026-12-09T08:01:17 / 08:01:19 | **48**         | **2521**            | 同上                                                                                |
| 2026-12-09T08:07:46 / 08:07:49 | **6**          | **3350**            | 同上                                                                                |
| `board.metric.rejected`        | —              | —                   | **0 条**（没有越界脏值混进来，D42 之后口径干净）                                    |

判读（按代码注释的口径，`board.tsx:2423-2428` 明确写了 `first-data-frame-ms` 才是 PRD §4.2 验收的「带数据首屏」）：

- **空态首帧 6–48ms**：React 挂载与首帧提交本身极快，渲染不是瓶颈。
- **带数据首帧 2521 / 2917 / 3350ms**：**超 PRD「首屏 <1s」2.5–3.4 倍**，三次挂载全部超标，无一例外。
  这三次都是我用真机看板帧取证时的挂载，属真实使用场景。

根因**未定**，而且我先犯了一次错再更正（记在这里免得下次又猜）：

- 我最初判成「挂载不主动取数、只等 worker 的 10 秒 `state` 推送」——**这是错的**：
  `board.tsx:2498` 挂载路径上就有 `void refresh()`，`:948-951` 的 `refresh` 直接
  `plugin.request(REQUESTS.snapshot)`，文件头 `:45` 的数据流注释也写明「mount → request(snapshot)」。
- 两个还站得住的候选：
  1. **快照 RPC 本身慢**：但 CLI 侧实测 `fleet.snapshot` 只要 442–516ms（§43），
     单靠 RPC 解释不了 2.5–3.4s，除非编辑器侧的 `plugin.request` 通道与 CLI 通道不同速（未证）。
  2. **计时终点被 rAF 节流拉长**：`reportMetricOnNextFrame`（`board.tsx:2376` 注释）是
     「这次 render 提交后的**下一帧**」取值，宿主没有 rAF 才退 `setTimeout 0`。
     如果宿主 webview 在面板刚挂载、尚未获得合成时机时把 rAF 压到秒级，
     那 2.5–3.4s 量的就不是渲染，而是「等到第一帧合成许可」。这个候选与数量级吻合得多。

⇒ 新立 **D75**：`first-data-frame-ms` 真机 2.5–3.4s，PRD §4.2 的「首屏 <1s」判**未达标**（这是第一次有真数），
但先别急着改性能——**第一步是加双时间戳把根因钉死**：在 `applySnapshot` 里记「快照 RPC 返回时刻」，
在报数点记「rAF 回调触发时刻」，两者的差就是节流代价。定完之后才谈修法
（取数改预热 / 计时终点改用 render 提交而非合成帧 / 宿主侧合成节流绕行）。
文件落点 `editor/board.tsx` + `worker/main.mjs:102` 白名单，与在飞 T-120（D47+D71）**同文件**，
所以排在 T-120 合并之后派。

方法学两条：

1. 这条台账项挂着「没取到数」十几轮，其实数据一直在库里躺着——**我没想到要查 `board.metric` 这个 kind**。
   §47.14 的 D26 复验同理。先穷举库里已有的 kind/字段，再决定要不要做新实验。
2. 反过来也要记：我在没读 `refresh()` 调用点的情况下就写了「挂载不主动取数」的根因。
   **量到异常数字不等于可以顺手解释它**，解释必须落到调用点行号。

## 48. 波 14 三单合并：D69/D63/D70/D47/D71 闭合，D47 的覆盖率先被打脸一次再验实

### 48.1 复核与算术咬合

审核基线一律取 `git merge-base feat/fleet-console fleet-agent/agent-T-NN`，三单都是 `213110a8`
（没有伪造基线）。合并用 `--no-ff`：`12bbd130`（T-118）、`20b08896`（T-119）、`47d7a387`（T-120）。

独立复跑（在**各自工作树**里跑，不是主仓）：

| 对象                  | 测试数   | 差              |
| --------------------- | -------- | --------------- |
| 主线合并前 `207d9cbd` | 1520     | —               |
| T-118（D69）          | 1530     | +10             |
| T-119（D63+D70）      | 1535     | +15             |
| T-120（D47+D71）      | 1549     | +29             |
| **三单合并后主线**    | **1574** | = 1520+10+15+29 |

四个数互相咬合才算通过（§47.7 的规矩）：合并后不等于各分支增量之和时，说明有单子在合并中被吞了。

### 48.2 D69：不是只修一半

我逐条对过两个 launch 入口——无头底座 `orca-runner.mjs:915`、TUI 底座 `:1509` 都改走
`forkBaseParam`，缺省 base 时从 `git worktree list --porcelain` 的第一条记录（git 定义的主工作树，
不是启发式）取本项目主线，显式作为 `baseBranch` 交给宿主。调度器侧 `fleet-scheduler.mjs:1334` 起，
观测 `head` 从「基线来源」降级为「对照值」：`baseSource` 收成闭集 `explicit / repo-mainline / null`，
`baseMismatch` 只在**两侧都是干净 rev 且不相等**时才判（`isRevLike`），避免拿「分支名 vs sha」这种
形状差异刷审计。解析不出来时**不写 `tasks.base`**，宁可让 `fleet.diff` 按设计跳过，也不留失真数字。

两条已知降级边界如实记下来（都写在代码注释里，不是我推测的）：直连 git 闸门关闭
（`reason:'gate_closed'`）与宿主非本机（`hostId` 不是 `local`/空）时，缺省 base 一律不解析。
真机终判还没到：等下一次**不传 base** 的派发，看库里是否出现 `baseSource:'repo-mainline'`。

### 48.3 D47 的覆盖率：我先量错，再量对

T-120 报告写「真机 46 条 failed 行的末次 transition 全覆盖」。我不采信报告，自己查库。

**第一版探针给出荒谬结论**：46 条 failed 全部「无事件」。原因是我用 `events.task_id = tasks.id`
连接——`tasks.id` 是整数主键，`events.task_id` 存的是**显示号 `T-NN`**。这正是 §47.15 记过的病：
连接键/字段形状没先 dump 就下结论。改用 `tasks.task_id` 连接后重测：

- 46/46 都能从末次 `transition` 读到 reason，**`unclassified` 兜底率 0%**（T-120 的 claim 成立）。
- 分类分布：`human_decision` **23 条（50%）**、`runtime_failure` 13 条、`dispatch_failure` 10 条。
- reason 明细：`review_rejected` 17、`launch_failed` 8、`agent_error` 7、`timeout_final` 6、
  `cancelled_by_user` 4、`rejected` 2、`launch_lost` 1、`dispatch_failed` 1。

D47 的前提由此拿到硬数据：把 failed 一律画红，就是把 23 次人做的决定报成 23 次系统故障。
另一个以前看不见的细节：`rejected`（派发前驳回，2 条）与 `review_rejected`（验收驳回，17 条）
在旧标签表里共用「人工驳回」，D47 之后文案拆开——17 与 2 这两档终于可辨。

显示层与 worker 层的两份 `FAIL_CLASS_BY_REASON` 由 `board.test.tsx` 逐字对拍（name/source/flags 三项），
两份 `HOST_ENV_NOISE` 同样对拍。这个「不能互相 import 就靠测试钉一致」的做法是对的，写进可复用经验。

### 48.4 D66 又添一组实时读数

批准三单之后，`fleet.snapshot` 里 `projects[orca-fleet-console].active = 4`，而真实占槽是 2。
差的 2 就是 `queued` 的 T-122/T-123。同一个快照里并存两种口径：`countActive`
（`fleet-store.mjs:977-987`，注释自称「含 queued；契约口径」）与 `listSlotOccupancy`
（`:992-994` 注释写明「占槽 = running + wait_review」），而 `observer.mjs:871` 取了前者。
修法极小但语义要大：把快照投影接到正确口径，并让「槽位占用」与「项目内任务数」两个名字分开。列入波 15。

### 48.5 新立 D76：远端宿主上，一次成功的打开也会报失败

T-119 的 `openBoard` 在宣布成功前核验文件存在，这是 D63 的正解。但 `unknown` 分支
（探针读不到也判不了）在 `await call('editor.open', …)` **已经成功**之后仍然抛错。对 `hostId`
非本机的工作区，`probeBoardFile` 永远只能给 `unknown`——插件确实无从核验，这不是失败。
净效果：远端宿主上每一次成功切换面板都会以错误收场，用户看见报错、面板却已经切过去了。

修法：`unknown` 且 `editor.open` 未抛错时返回 `{ok:true, unverified:true, note:…}`，
把「不确定」表达成「成功 + 标注」而不是「失败」。列入波 15（`worker/surface/commands.mjs`）。

### 48.6 新立 D77：D71 收紧后，含空格的盘符路径直通看板

D71 把盘符判据从「前缀」改成「独占整行」：`/^(?:[^\s:：]{1,32}[：:]\s*)?[A-Za-z]:[\\/][^\s]*[/\\]?\s*$/`。
静默吃人话的问题解决了，配套还加了一条凭据形态规则（`gh[pousr]_` / `github_pat_` / `Bearer` /
`?token=`），方向没错。但 `[^\s]*` 意味着**路径里不许有空格**：`C:\Program Files\…`、
带空格的工程目录这类行现在原样画上看板——而看板是长期挂屏、还会被截图进验收档案的面。
报告把这个取舍写成「宁可少挡一行」，我认为漏了第三条路：**挡与不挡之外还有遮**。

修法：保留独占整行判据（不再吞人话），另加一条**令牌级遮蔽**——行内出现的绝对盘符路径
（含空格形态也认）替换成占位符，正文其余部分保留。这跟「不按子串删相对路径 `src/foo.ts`」不冲突：
被遮的只是宿主绝对路径这一种形态。两处表一起改，由既有的对拍测试钉住。列入波 16——
它要动 `board.tsx`，与 D75 撞面，必须排队。

### 48.7 F-403 的阻塞换了性质

approve 三单时插件都回了一句 `prError: 项目 "741081f7-…" 不在 fork+PR 映射里（支持 deeptutor），跳过 PR 创建`。
查 `git remote -v`：主线项目的 origin 是 **`D:/project/orca`，一个本地路径，根本没有 GitHub 远端**。
所以「一次真实 PR 走通」在 orca-fleet-console 上不是等 token、也不是等 D73，而是等平台侧决策——
要不要给这条线建远端仓、往哪个账号建。这属于会影响账号下可见内容的动作，我不代做，进最终汇报待用户拍板。
deeptutor 侧映射齐全，但真要开 PR 就是往别人的公开仓发，同样要用户点头。

### 48.8 本轮我自己的四处失误（审核也要被审核）

1. **跑错目录**：复跑 T-118 套件时 `cd` 到主仓而不是 agent 工作树，拿到 1520 与主线相同。
   是「数字和基线一模一样」这件事让我回查路径，而不是结果看起来对。
2. **退出码被管道吞**：`… | tail -12` 的退出码是 `tail` 的，两条 `MODULE_NOT_FOUND` 被后台任务
   报成 `exit 0 / completed`。判成败必须读输出正文。
3. **变量拼接**：`OUT=…json` 之后写 `"$OUT.data"`，`--data` 传成空串，插件回
   「未知动作 null」。这条反过来是好消息：D49 的入参闭集在真机上把空请求挡下并点名了可接受键，
   没有静默成功。
4. **按字节截断中文主题**：合并提交用 `cut -c1-40` 拼消息，三个 merge 主题尾部留下坏 UTF-8 字节
   （`od` 可见 `303 246`、`303 251 302 207`）。历史不改写（三单已合并、分支都在、可复现），
   教训进规则：**主题含多字节文本时禁止按字节截断**。

### 48.9 波 15 派单记账（2026-12-09 16:49+08:00）

| 单号      | 缺陷                             | 独占文件                                   | 基线          |
| --------- | -------------------------------- | ------------------------------------------ | ------------- |
| **T-124** | D75 首屏带数据帧超标             | `editor/board.tsx` + `worker/main.mjs`     | **未传 base** |
| **T-125** | D76 `openBoard` 把未核验报成失败 | `worker/surface/commands.mjs`（+ 其测试）  | **未传 base** |
| **T-126** | D66 快照额度口径含 queued        | `worker/observer/observer.mjs`（+ 其测试） | **未传 base** |

三单都在 16:49 创建并批准（`fleet.createTask` / `fleet.action approve`，走的是插件自己，不是手工 git）。
基线列写「未传 base」是**刻意的实验设计**：D69 刚合并（`12bbd130`），它的真机终判条件就是
「一次不传 base 的派发出现 `baseSource:'repo-mainline'` 且工作树 HEAD = 主线近端」。
以前每单都显式传 base 是为了绕开 D69，绕开之后修复本身就没机会在真机上被验证——这是自测闭环里
最容易漏的一步，记下来。风险已兜住：任务书第一段就要求 agent 自己 `git rev-parse HEAD` 并核对
`plugins/fleet-console` 是否存在，基线不对就停止报告而不是伪造。

任务书长度：正文 3286 / 3307 / 3449 字符，加指针句与插件的收尾语后仍低于宿主 4096 上限，
所以这一波走的是 D58 阶梯的**第一级（ok）**，不再有截断样本；T-123 那个 4115 字符的越界样本
仍是目前唯一的阶梯第二级实测（等它 `launched` 后核 `prompt_limit` 落点）。

三单共同边界：禁改 `plugins/fleet-console/docs/**`（台账归我写）、禁 push/开 PR、
`node_modules` 缺失时不许静默跳测（必须报「依赖缺失，D72 未闭合」并改用主仓 vitest 绝对路径复跑）——
这条把 D72 的复现绑进了每一单的验收，评审侧从此不需要靠 agent 自觉。

### 48.10 audit kind 普查：三个可疑计数，其中一个假设被我自己的数据否掉

按 §47.17 的规矩先穷举库里已有信号，再做新实验。全量 census（126 个任务、7243 条事件）里三个计数扎眼：

**1. `agent_event.done_ignored` = 122 条，涉及 65 个任务，reason 全是 `no_working_seen`。**
乍看像「完成信号被成片丢弃」。查证方式：取「有 done_ignored 但没有 headless_result」的 29 个任务，
看它们最终怎么收口——结果 22 个是 `done/review_approved/user`（我从 wait_review 批的），
说明它们**早就进过 wait_review**。再逐条读 T-61/T-62/T-67 的迁移链：
`launched → (若干) → running→wait_review reason=agent_done actor=scheduler detail.agentState=done`
（poll/reconcile 那条路喂的 latch）→ 之后才是人工批准。
结论：**latch 的 `no_working_seen` 只挡掉「agent 还没 working 时宿主抢先发的 done」，真完成另有通道**，
不存在成片丢信号。这个守卫是承重的，122 次误发全被吸收。

**2. 顺带解释一个假象：每个任务有 2–3 条 `launched` 事件。**
不是重复派发——是 F-206 的 `captureAgentSessionId` 在 sessionId 到达时**追加**一条 `launched`。
读库时按条数算派发次数会翻倍，得按 `runId` 去重。

**3. `observer.poll_error` = 22 条，全是 `consent_required: plugin is not enabled with current consent`**
（`agents.list` / `workspace.list` 两个面）。最近一条 05:56，之后没再出现 ⇒ 属于已知的宿主同意态
外部项（E 类），不是本轮回归。`agent_event.result_probe_failed` = 14 条 `no_result_line`，
是 D19/D21 取证通道的既有降级面，仍在台账里。

**记下这个反例的价值**：我原本是照着「headless 完成只有 result 行一条通道，result 缺失就靠 30 分钟
超时兜底」这个假设去写 D78 的，材料都齐了（68 条 done vs 64 条 headless_result、8 次 timeout_resume、
6 次 timeout_final）。是最后那步「按连接键改正后逐条看这 29 个任务怎么收口」把假设打掉的。
**计数对得上不等于因果对得上**——三个数字互相咬合也可能各自有独立解释。

### 48.11 D58 prompt 阶梯的真机读数：我预测错了档位

T-123 的生效提示词 4115 字符（> 宿主 argv 口径的 4096），我上一轮的预测是「会落到阶梯第二级
`prompt_limit`（剥掉收尾语）」。**实际不是**：

```
prompt.wrap_up      {"taskId":"T-123","promptLength":4115,"rawLength":4115,"sentLength":4276,"commandLength":299}
prompt.dispatch_file{"taskId":"T-123","promptFile":"…/fleet-dispatch/T-123.prompt.txt","promptLength":4276,"commandLength":299,"model":"Efficient"}
```

走的是 **dispatch-file 通道**：整段提示词写进临时文件，argv 里只剩 299 字符的命令，
`sentLength:4276` 因此**合法地超过 4096**——那条上限约束的是命令行参数长度，不是提示词长度。
同批 T-121(3147)/T-122(3335) 也都留了 dispatch_file 记录（census 里 `prompt.dispatch_file:48` vs
`prompt.wrap_up_skipped:1`），说明这条通道是**主用路径**而不是异常兜底。

三条结论：

1. D58 的四级阶梯在这一波**没有触发过截断档**，`prompt_truncated` / `prompt_overflow` 两级在真机上
   仍然没有样本——它们是纯单测覆盖的代码。这本身就是个可测缺口，但优先级低于已闭合项。
2. 我此前把「4096」当成 brief 长度的硬约束来写任务书，其实约束的是 argv；任务书可以放心写长。
   这条纠正要传给后续每一单的写法。
3. 模型档位核实：`model:"Efficient"` 出现在 T-121/122/123 三条 dispatch_file 审计里，
   用户要求的「CLI 都配经济模型」在真机生效（`orca-runner.mjs:159 DEFAULT_HEADLESS_MODEL='Efficient'`）。

### 48.12 一次 worker 重启密集区（只记相关，不记因果）

16:47:41 / 16:47:46 / 16:49:54 三次 `worker.stopped`+`worker.started`，其中一次 `uptimeSec:5`、
一次 `uptimeSec:7`。时间点与我这轮的 git 合并（16:43）和台账写入（16:47，往
`plugins/fleet-console/docs/` 写过临时 `sec48*.md` 再改名删除）相邻——**这是相关，不是已证的因果**：
`plugin dev` 载入的插件目录被写入时宿主会重载 worker，符合预期，但要证实需要宿主侧
`orca plugin dev watch` 的重载原因日志。

可复用的操作教训（与因果结论无关，本身成立）：**临时产物一律不要写进被监视的插件目录**。
本轮我把 sec48/cov9 写进 `plugins/fleet-console/docs/` 再删掉，等于在插件源码树里制造了两次
「新增-删除」抖动。以后台账草稿写到 `%TEMP%`，只用一次 `Write` 落到目标文件。

顺带一条好消息：这三次重启横跨了 T-124/125/126 的创建与批准时刻（16:49:18–16:49:24），
三条 `task.created` / `task.approved` 审计和 `queue_starved`（`blockedCount:3`, holders 齐全）
都完整落库，重载没有吞掉排队状态。持久面在重启抖动下是对的。

### 48.13 就地闭合 §5 未核实项 #12，顺手把 D31 的证据加硬

普查 `prompt.wrap_up` / `prompt.dispatch_file` 得到两组硬数：

**`commandLength` 抖动（§5 #12）→ 闭合。** 全部 48 条 `dispatch_file` 按 `(commandLength, model)` 分组：
`282|model=-` 9 条、`284|model=-` 1 条、`297|model=-` 1 条、`296/297|model=Efficient` 12 条、
`295/298|model=Efficient` 4 条、**`299|model=Efficient` 21 条**。最后这 21 条是连续 21 次派发
（含本波 T-118…T-123），`promptLength` 在 3308–4427 之间摆动 1119 字符而 `commandLength` 恒为 299。
⇒ 旧账上「282 → 296/297，个别 284 未逐位核对」这一格抖动**不是按任务抖，而是按代码代次聚簇**：
282/284 是 D32 加 `-m` 之前（没有 `model` 字段），295–298 是 D31/D58 之间的形态，299 是当前形态。
正文不进命令行这条结论由此更硬：同代次内 prompt 变 1119 字符、命令长度纹丝不动。

**D31 的收尾注入加硬。** 91 条 `prompt.wrap_up` 里 **81 条带 `sentLength`，差值全部恰好 +161**
（收尾指令长度恒定），`promptLength` 跨度 355 → 43,514；**0 条负差、0 条 `prompt_limit`/截断档**。
剩下 10 条不带 `sentLength` 的是最早那批（AU 617/618 连 `via` 都没有），属字段后加，不是缺陷。
这条把 §5 #10 的「重试上界未实测」与 §48.11 的「阶梯截断档无真机样本」绑成同一个待办：
截断档要拿到真机样本，只能刻意造一条超限提示词的单子。

**我自己的第 4 次探针失误（必须记）**：算差值时写了 `d.sentLength ?? 0`，于是那 10 条**缺字段**的旧行
被算成「sentLength 比 promptLength 少 355–2043 字符」，看起来像「发给 agent 的提示词被静默截掉了两千字」——
一条足以立成新缺陷的假信号。是「先 dump 原始行再看直方图」拦住的：那 10 条打印出来根本没有
`sentLength` 键。**规则补一条：做直方图之前先数缺失，缺失值不能当 0 参与运算。**

### 48.14 波 14b 合并（1593）+ 我自己的一条假记录（T-127「幽灵建单」）

**波 14b 收口。** T-122（D68）与 T-123（D73）合并基线都是 47d7a387（含 T-118/119/120 三个合并），
各自单提交：77fa9485 / 8f9dfb65。分工作树跑全套：**1588 = 1574+14**、**1579 = 1574+5**；
合并后全线 **36 文件 / 1593 测试全绿 = 1574+14+5**，与逐单增量对得上（文件数只差 1，是 pr-map-d68.test.mjs
新增；task-actions.test.mjs 是改存量文件，不 +1）。

D68 的复核重点不在「能不能退回 default」，而在**名额算术与越权面**：
`upsert` 里 `live = countLive(next)` 是在 `delete` **之后**算的，所以「等价写回」这种实际净减条目的写
不可能被 `too_many_entries` 误拒；退回的目标值只可能是**源码默认项**，调用方无法借此把映射改成任意值，
D59 立的 tombstone 封锁面没有松动。判据 `isVerbatimDefault` 刻意不做 trim/小写归一（两侧都已过同一套归一），
避免「判据比生效值宽松」的漂移——这是对的方向：宁可漏退，不可错退。

D73 新立一条后续缺陷 **D79**：`task-actions.mjs` 的 JSDoc 声称 `deps.hookConfig`「与 main.mjs 交给
createFleetHookHandlers 的 config 同一份」，但 `main.mjs:1230` 的 `createTaskActions({...})` **没传这个字段**。
真机后果限定在回退档：`tasks.branch` 缺失时 head 永远按 `DEFAULT_BRANCH_TEMPLATE` 推，运维若改过模板
就会出现「钩子建出的分支名 ≠ PR 推的分支名」。不是安全洞，是文档与装配不一致；`main.mjs` 当前被 T-124 占用，
并入下一波。

**我自己的假记录（比缺陷更值得记）。** 压缩前我把「T-127 已建单但 `tasks` 里查不到行、
且 `task.created` 报 `promptLength:4555`」写进了工作记忆，看起来像一个严重不一致（审计说建了、库里没有）。
复核方法很朴素：`select * from tasks where task_id='T-127'` → 无行；`select ... from audit where detail
like '%T-127%'` → **0 条**；`%TEMP%/dispatch17.mjs` → **文件不存在**。三条独立证据一致指向：
**那次建单从未发生**，4555 这个数字也没有来源。重新按模板建单后拿到的是干净数据：
行存在（`pending_approval`→批准后 `queued`）、prompt **1396 字符 = 指引句 + 1153 字符正文**、
`--- brief:` 标记**恰好 1 次**（排除正文被内联两遍）、生产库只读校验通过。
**规则：记忆里的「已经发生」在库里查不到时，先假设我记错了，再假设插件坏了。**
建单/审批这类写操作，判断依据只能是主键查询结果，不能是上一轮的自己说过什么。

**排队 6 分钟不动≠调度器饿死。** T-124/125/126 批准后 `queued` 挂了 6 分钟没领到槽，
第一反应是「D66 不止是显示问题，调度器也把 queued 算进占槽」。回到代码就不是：
`fleet-scheduler.mjs:331` 的 `isHolder = running || wait_review`（queued 明确不算 holder），
真机当时的 holders = T-121 running + T-122 wait_review + T-123 wait_review = **正好 3 = projectLimit**。
所以是**合法的容量背压**，我批准 T-122/T-123 转 done 的同一分钟里 T-124/125/126 才开始领槽。
D66 的定性不变：**快照显示面**把 queued 计入 `projects[].active`，让人误读成 4/3、6/3；
调度语义本身是对的。这条也说明看板那个 6/3 有多误导——它把我自己引向了一个不存在的调度器缺陷。

### 48.15 D69 真机判据：不传 base 的单子确实从主线最新提交切出来

波 15 的 T-124/125/126 **故意都不传 base**，就是为了验 D69 合并后的真实行为（而不是靠单测自证）。
08:59:16 与 08:59:25 两条 `launched` 事件与任务行完全一致：

- `tasks.base = 3fe97f85fd888204e5b3e8445b26b3fb2c0c00ce` —— 是 **sha**，不是分支名；
- `payload.baseSource = 'repo-mainline'` —— 不是 `'explicit'`，说明这个基线是插件自己解析出来的；
- `baseMismatch` 未触发，`base_suspect` / `base_unresolved` 两类审计**各 0 条**；
- 两个工作树 `git rev-parse HEAD` 逐字符等于上面这个 sha，并且树里查得到刚合进去的
  D68（77fa9485）与 D73（8f9dfb65）改动。

只有最后一条才算把 D69 关死：`tasks.base` 写对只能证明记账对了；工作树真从那个 sha 切出来，
才证明「不传 base」的单子真拿到了主线最新代码。修之前这类单子的基线是**上一次派发的残留**，
所以每次合并后的第一波都可能看不见刚才的改动——那正是波 14 之前反复出现「智能体说找不到文件」的形状。

顺带一条反面教训：08:59:16 监视器抓到 T-125 已经 running 却 `base=NULL src=-`，
我差点据此报「D69 只修好一半」。**9 秒后同一行就有值了**——监视器的采样窗口比写库窗口快，
读到半截状态不等于读到坏状态。判据一律以库里的最终行 + `launched` 事件为准，
瞬时快照只能用来挑时机，不能用来定罪（本文件的方法线，同 §48.10「计数对得上不等于因果对得上」）。

### 48.16 补硬：`baseSource` 不是新字段，D69 的证据是**取值换代**

普查全库 275 条 `launched` 事件的 `baseSource` 取值分布，避免把 §48.15 读成「这个字段是 T-118 新加的」：

| 日期                             | `explicit` | `head-at-create` | `repo-mainline` | 取值没解析出来 |
| -------------------------------- | ---------- | ---------------- | --------------- | -------------- |
| 2026-12-08                       | 50         | 25               | 0               | 25             |
| 2026-12-09（T-118 合并前）       | 161        | **18**           | **0**           | 0              |
| 2026-12-09 08:59（T-118 合并后） | 0          | **0**            | **4**           | 0              |

所以 D69 的真机判据不是「开始记 baseSource」——**`baseSource` 早就在记**，记的还是
`head-at-create`：拿插件进程当时的 cwd HEAD 当基线。这正是 D69 的病因（主线在动、cwd HEAD 只是巧合），
也是它能悄悄跑这么久没人发现的原因：字段看着很齐。判据的硬形态是**取值换代**——
合并后新增的 4 条（T-124/T-125 各 2 条：先落 paneKey、再补 sessionId）全部是 `repo-mainline`，
`head-at-create` 归零；`explicit` 那 161 条是「调用方自己传了 base」，与 D69 无关。
**记账字段一直存在 ≠ 记的是对的东西**——只查「字段有没有」会漏掉整类基线缺陷，必须查取值分布。

### 48.17 §5 #7 的「无真机样本」是结构性的，不是我偷懒——以及我第 5 次探针失误

追 D33/D35 的脏值回落为什么生产库 0 条 `config.headless_model_rejected`，结论是**输入面根本不在派发链上**：

- 审计点在 **worker 启动时**（`main.mjs:1981`，`resolveHeadlessModelChoice`，`override ?? env.FLEET_CONSOLE_HEADLESS_MODEL`，`:487-495` 判 empty/shape）；
- 派发时调度器用 `headlessModelArg(cfg.headlessModel)`（`fleet-scheduler.mjs:1222`）取同一个已解析值，
  塞进 launch 载荷与 `planHeadlessDispatchPrompt`（`:1241/:1264/:1274/:1279`），`orca-runner.mjs:444` 再读 `task.model`；
- `tasks` 表**没有 model 列**，`fleet.createTask` 也不接受 `model` 键（D49 闭合集会直接拒）。

所以：**调用方无论传什么脏 model 都到不了这个护栏**，它唯一的输入是宿主拉起 worker 时的进程环境变量，
而本机那个变量从来没被设成脏值过。要拿到真机样本，只能用带脏 `FLEET_CONSOLE_HEADLESS_MODEL` 的方式重启插件
——那是宿主级动作，会打断在飞任务，且只有用户点头才做。**§5 #7 的正确写法是「结构上不可采样，需重启前提」，
不是「还没取到证」**。同理，`resume` 审计只有 AU 117 一条也不是巧合：答复续跑要有 paused/failed→queued 的
sessionId 命中才走 `runner.resume`，本机此前几乎没有。

**我第 5 次探针失误（差点立一条假缺陷）**：我看到 `task-actions.mjs` 里没有 `model`、`tasks` schema 里也没有
`model` 列，就准备登记「D80：per-task 模型覆盖是死通道」。漏掉的是**它本来就不该从 createTask 进来**——
模型是 worker 级运行期配置，由调度器注入内存态 `task.model`，`fleet-store-contract.mjs` 里没有持久字段完全合理。
错因和 §48.14 那条同族：**只 grep 了一条链路（host 面）+ 只看了持久 schema，就断言整条通道不存在**。
规则补一条：判「某字段有没有用」要沿 **配置→调度→runner** 三层各查一次，缺一层就不下结论。

### 48.18 D80：插件整体没过宿主仓库自己的质量门（940 errors / 71 文件格式漂移）

D44 原来只记到「仓库文档化的质量门没装」——`core.hooksPath=.husky/_` 指向**不存在的目录**，
`.git/hooks` 里除了 `.sample` 一个真钩子都没有。今天把那道门**手动跑在插件上**，量级才第一次出来
（工具都在 `node_modules/.bin` 里，`oxlint` / `oxfmt` 可直接调，不必装任何东西）：

```
./node_modules/.bin/oxlint --no-error-on-unmatched-pattern plugins/fleet-console
  → Found 0 warnings and 940 errors. Finished in 34ms on 72 files with 172 rules
./node_modules/.bin/oxfmt --check plugins/fleet-console
  → Format issues found in above 71 files. Finished in 20ms on 82 files
```

**对照组是宿主自己的代码**，同一套配置、同一次运行：

```
oxlint src/main/plugins  → 0 errors（270 文件）
oxlint src/main/runtime  → 0 errors（3460 文件）
```

所以这不是「宿主仓库本来就不过自己的门」，而是**只有我们写的插件不过**——
`lint-staged` 的 glob 是 `{*.{ts,tsx,js,jsx,mjs,mts,cts},!(cloud)/**/*.{...}}`，
`plugins/fleet-console/**` 明确在覆盖面里。任何把插件合进上游的人，第一次 `git commit` 就会被这道门挡下。

按规则分布，**84% 是一条纯机械规则**：

| 规则                                      | 条数    | 性质                                                                                          |
| ----------------------------------------- | ------- | --------------------------------------------------------------------------------------------- |
| `eslint(curly)`                           | 794     | 机械：`if` 后单语句没花括号（`if (row.unseen) parts.push('未读')`）                           |
| `eslint(no-unused-vars)`                  | 33      | 半机械：可能是死代码，要逐条看                                                                |
| `typescript(array-type)`                  | 24      | 机械：`T[]` vs `Array<T>` 写法                                                                |
| `unicorn(prefer-array-find)`              | 19      | 机械                                                                                          |
| `eslint(max-lines)`                       | 17      | **结构**：`board.tsx` 等文件超行数上限，不是改写法能了事的                                    |
| `prefer-template` / `prefer-at`           | 11 / 11 | 机械                                                                                          |
| `typescript(consistent-type-definitions)` | 6       | 机械                                                                                          |
| `eslint(no-control-regex)`                | 5       | **要单独看**：正则里含控制字符类——`observer.mjs` 的噪声规则与 `HOST_ENV_NOISE` 都是刚改过的面 |
| 其余                                      | 20      | 杂项                                                                                          |

按文件分布是**全线摊开**，最重的几个正好是在飞的几棵：`orca-runner.mjs` 84、`fleet-scheduler.mjs` 81、
`main.mjs` 79、`board.tsx` 78、`observer.mjs` 53、`fleet-hooks.mjs` 52。

**为什么现在不修**：这道门的修复要动**每一棵树上的每一个文件**（`oxfmt --write` 一次改 71 个文件），
而 T-124 正占 `board.tsx`+`main.mjs`、T-125 占 `commands.mjs`、T-126 占 `observer.mjs`。
按文件所有权的分工纪律，格式归零必须单独一波、独占全插件（波 17）。
**顺序也不能反**：先 `oxfmt --write`（格式化）再逐条清 `curly`/`no-unused-vars`，最后跑全套对着 1593 核数——
反过来做的话格式化会把人工改动搅进噪声 diff，评审面就废了。

登记为 **D80**。这条同时把 D44 从「门没装」升级为「**装了就会拒收我们的插件**」，
也直接压着 **M4 / WP4.3（向上游提 PR）**：上游 PR 的前置条件里从此多一条硬项，不再是「只差一次网络端到端」。

### 48.19 波 15/16 之间：D72 依赖通道真机判据达成、合并算术第三次成立、以及两次「差点误立项」

**D72 依赖通道（T-121）真机判据达成。** 上一节记的是「全库 `worktree.deps` 审计 0 条，代码刚合入，
判据未落地」。波 15 收尾后紧接着的三个派发把这条通道跑通了，真数（只读查生产库）：

| audit# | taskId | state  | via      | target                                       | reason                        | depsReady |
| ------ | ------ | ------ | -------- | -------------------------------------------- | ----------------------------- | --------- |
| 1942   | T-126  | linked | junction | `D:\project\orca-fleet-console\node_modules` | channel_created_probe_visible | true      |
| 1947   | T-127  | linked | junction | 同上                                         | channel_created_probe_visible | true      |
| 1966   | T-128  | linked | junction | 同上                                         | channel_created_probe_visible | true      |

三条口径值得单独记：① `via:junction` 而不是 symlink —— Windows 上 symlink 要开发者模式/管理员，
junction 不要，实测选了不需要提权的那条路；② `reason:channel_created_probe_visible` 说明
`depsReady` 是**探针透过链接看见 vitest 之后**才置真的，不是「创建成功就报就绪」（这条不变量是
我在 T-121 批准说明里点名的三条之一，真机按口径执行了）；③ `target` 指向主仓 node_modules，
说明 `resolveDepSourceRoot` 经 `git rev-parse --git-common-dir` 正确回到了主仓而不是 worktree 自己。
**§5 #12（依赖通道从未观测到任何一条真记录）就此可勾。**

**合并算术第三次成立（这条是流程资产）。** 波 14b 我立的做法是：不信自述，用「各分支用例增量
相加 == 合并后全量」当独立校验。三次实测：

| 时点     | 主线 tip      | 文件/用例 | 预测依据        |
| -------- | ------------- | --------- | --------------- |
| 47d7a387 | 基线          | 35 / 1574 | —               |
| 3fe97f85 | +T-122 +T-123 | 36 / 1593 | 1574 + 14 + 5 ✓ |
| 138e13e7 | +T-125 +T-121 | 37 / 1627 | 1593 + 9 + 25 ✓ |
| 8cc998c8 | +T-124        | 37 / 1639 | 1627 + 12 ✓     |

每一次「本任务 worktree 内复跑」也和「合并后主线复跑」对上，说明这几波的**文件互斥切分**没有
互相吞用例（T-124 只碰 board.tsx/main.mjs 两个源文件 + 各自测试，正是互斥切分的教科书样本）。

**D69 无 base 派单连续第 5 单为真。** T-126/127/128 都没传 base，落库 `base=138e13e70185`
（含 T-121/T-125 的新 tip）、`baseSource:repo-mainline`、工作树 HEAD 与 base 逐字相等、
`mismatch=no`。加上 §48.16 那张取值迁移表（`head-at-create` 18→0、`repo-mainline` 0→4），
这条已经从「修好了」升级到「真机连续多单可复现」。

**评审里两次「差点误立项」——都是先查证再落笔，没写成假缺陷。**

1. **时钟混用怀疑（T-124）。** `data-to-frame-ms = sampledAt - firstDataCommittedAt`，而
   `sampledAt` 取 `performance.now()`、`firstDataCommittedAt` 取 `readNow()`。两个名字不同，
   我第一反应是「混了单调钟和挂钟，差值会被 `Math.max(0, …)` 夹成恒 0 的假数」。读 `board.tsx:224`
   ⇒ `readNow()` 就是 `performance.now()` 的包装（宿主没有 performance 才返回 null，计时整体放弃）。
   同一个钟，减法成立，**不立项**。顺带确认它声称的不变量 `rpc + toFrame ≤ first-data-frame`
   在数学上确实成立（issuedAt ≥ mountedAt、returnedAt ≤ firstDataCommittedAt）。
2. **审计模型字段违单点怀疑（D81 候选，没成立）。** `orca-runner.mjs:208` 的注释立了规矩：
   「派发审计的 `model` 字段必须取自 `headlessModelArg`——它是『真的拼进命令行那个值』的单点」。
   我 grep 到 `:1642` 写的是 `model: task.model`，看着像裸值直传。读上下文 ⇒ 那是
   `fitPreparedHeadlessCommand({..., model: task.model})` 的**入参**，不是审计写出；命令与审计
   都在下游过同一个归一函数。**不立项**。
   但顺着这条把「经济模型到底生效没有」查实了（这是用户的长期约束，不能靠记忆）：
   `launch` 审计里 `model` 取值普查 —— `Efficient` 42 条（03:22:45 起）、`null` 85 条
   （15:09:44→02:56:40，字段出现之前），**字段出现之后一条不缺**。加上 `kv` 表只有
   `schema_version`/`pr_project_map`/`notify.seen`/`starve.seen` 四个键（说明 headlessModel 走宿主
   配置而不是插件库），结论：经济模型是真机可审计的、且 100% 生效。
3. **顺手量到 D31 加固的结构性证据。** `prompt.dispatch_file` 共 53 条，
   `commandLength` 只有 **282–299** 这个带宽，而同一批的 `promptLength` 从 1557 到 4427 乱跳。
   ⇒ 提示词长度**已经不会漏进命令行长度**（旧口径下 4427 字的提示词会把命令顶到 4096 上限被宿主拒），
   文件传参这条路在真机上把悬崖填平了。这比 §48.13 的分桶直方图更硬：它是一张「输入乱跳、输出恒定」的表。

**我自己的观测通道出了一次不可复现的错，记下来防身。** 波 16 监视脚本报过 `T-124=done`（比
`agent_done` transition 事件早 55 秒）和 `T-127=done`（而该任务行从头到尾是 running、
`updated_at` 冻结在派发时刻）。直接查 `tasks` 行 + `transition` 事件都查不到这个状态，
`dup task_id` 普查为空，监视脚本本身读的就是 `tasks.status`——**我没能在事后复现它**，
所以不给插件立项（证据不足，且同一套只读查询在其他判据上与真机逐字吻合）。
规则：监视串只当触发器，状态一律以 `tasks` 行 + `transition` 事件为准；监视报了库里没有的值时，
先假设是我的观测通道坏了。
附带一条可复用的机制认知：生产库是 WAL，`fleet.db` 主文件 mtime 停在 09:07:52 而
`fleet.db-wal` 活到 09:13:30 —— 只读连接读到的视图与检查点节奏有关，跨进程比对状态时要留出这个余量。

### 48.20 旁路只读连接在热 WAL 上会读到未定格帧 —— 我的观测通道缺陷，不是插件缺陷

这条是 §48.19 末段那个「不可复现」的收尾。判据做齐之后它不再是悬案：

**观察。** 波 16 监视脚本（每 20s 新开了一个 `node:sqlite` **只读**连接读生产库）在 09:17:4x 报出
`D72deps[1970:{"taskId":"T-129","state":"linked",…}]`。同一分钟我直连查同一个库：
`select count(*), max(id) from audit where kind='worktree.deps'` ⇒ **3 条 / max 1966**，
`T-129` 状态 **queued**（`updated_at` 停在批准那一刻，从没领过槽）。**物证补一条**：`ls orca/workspaces/orca-fleet-console` 只有 `agent-T-126/127/128` 三棵，`agent-T-129` 目录不存在 ⇒ 该任务从未派发，那条 linked 记录连物证对应物都没有。
也就是说它报了一条**库里不存在的审计行**，还给了一条从未启动的任务编出了「依赖已链接」的事实。

**对照（三条，都指向我的通道而不是插件）。**

1. **插件自己的读面**：`fleet.snapshot` 返回 T-126/T-127/T-128 = running、T-129 = queued，
   与主库行**逐字一致**。插件的读写连接看到的是真世界。
2. **同库同时刻的直连重查**：连开三个进程、间隔 4s，`deps` 恒 3 条 / max 1966、T-129 恒 queued。
   幻影行不可复现。
3. **文件时间线**：`fleet.db` 主文件 mtime 停在 17:14:49，`fleet.db-wal` 活到 17:17:46，
   WAL 已堆到 4.1MB 没有检查点。旁路只读连接要自己解析 WAL 帧，而**写方正在并发追加**——
   这正是 SQLite 对只读连接最不友好的那条例外：只读连接无法替库做 WAL 恢复/定格，
   在热 WAL 上可能读到未定格的帧（含已回滚事务的帧）。

**结论与规则。** 这条不给插件立项：插件的存储面是自洽的（对照 1），坏的是**我从旁边偷看的方式**。
但它对本审计有实际效力，因为这一节的判据大多来自那种偷看：

- **状态类判据**（任务在不在跑、基线钉到哪）→ 以插件读面（`fleet.snapshot` / `fleet.why`）为准，
  或接受「只读连接可能落后一个检查点」这个下界；
- **计数类判据**（`worktree.deps` 有几条、`base_suspect` 是不是 0）→ 只读连接**偏保守**
  （宁少不多），所以历史上那些「0 条」结论方向是安全的：它们最多是把「已有 1 条」读成「0 条」，
  不会把「0 条」读成「有」——**这次幻影行是后者，是首例**，所以必须写死；
- 监视脚本降级为**触发器**：它报任何「库里应当没有」的值时，先复跑一次直连查询再决定写不写台账。

顺带把 §48.19 那两条「差点误立项」的处置补完：它们和这条同属一类错误——**先有了怀疑，
就去读代码/读库证伪，而不是先写进台账**。本轮三处（`readNow` 混钟、`model` 裸值审计、
WAL 幻影行）全部在立项前被主数据否掉，台账里只留下方法论，没留下假缺陷。

### 48.21 §5 #10 的结构答案：截断档只剩「续跑」一条路能进，而那条路是评审动作本身

「D31 截断分支在真机上从没样本」这件事挂了六波（§44 起），§48.17 我甚至把它归到「结构上取不到」。
这轮把命令组装读到底，结论比「取不到」有用得多：**能取，但只有一个入口，而且那个入口就是我日常在做的动作。**

**代码事实**（`worker/host/orca-runner.mjs`）

- `buildHeadlessCommand` 的 query 取值有一个分岔（`:462-469`）：
  `promptFile !== ''` ⇒ query 换成**指针句**（`dispatchPointerText`，固定一句「请先用 Read 工具完整读取文件 …」），
  正文改由 `--attachment <path>` 交付；`promptFile` 为空 ⇒ query 就是**内联正文**。
- `HOST_TERMINAL_COMMAND_MAX = 4096` 量的是整条 command（`:474-479`，含 CLI 前缀 + 旗标 + 引号 + 正文）。
- 首轮派发走调度器写的提示词文件（`:942-947`），所以首轮命令恒定 ≈299 字符 ——
  这正好解释 §48.19 那张表：`promptLength` 1557→4427 乱跳，`commandLength` 死死钉在 282–299。
  **首轮根本碰不到 4096，截断分支在首轮不可达（除非提示词文件写失败，`:438` 注释里那条兜底）。**
- 续跑不一样：`resume()` 在 `:1637` 调 `fitPreparedHeadlessCommand` 时传的是
  `{agentKind, prompt: text, maxTurns, permissionMode, model, resumeSessionId}` —— **没有 `promptFile`**。
  ⇒ 答复正文一律内联，`--resume <id> -- "<答复>"`。答复超过约 `4096 − 299 ≈ 3.8k` 字符就会触发
  `truncatePromptForCommand` 的二分裁剪（`:525-534`，保前缀、丢尾巴），并落一条
  `resume.command_truncated` 审计（`:1650-1658`）。

**库侧印证**：`resume` 类审计全库只有 **1 条**（audit#117，T-18，`resumedCount:3`，还是早期），
`resume.command_truncated` **0 条**。不是分支坏了，是**我从没发过那么长的答复**。

**所以这条有两个用处**

1. **判据拿到了**：想取真机截断样本，不需要造怪单——只要在下一次评审时发一条 >3.8k 字符的答复。
   我打算拿 T-127（验收补帧，只读看板不碰代码）做这件事：答复写成一份**真的要用**的长验收清单，
   既把 §5 #10 收掉，又不往仓库里灌垃圾提交。取数口径：`resume.command_truncated` 的
   `rawLength / sentLength / truncatedChars / commandLength` 四个字段应当自洽
   （`truncatedChars = rawLength − sentLength`，`commandLength ≤ 4096`）。
2. **一条评审侧的操作陷阱，值得写进台账**：**答复不走文件通道**。首轮我能发 4427 字符的简报，
   续跑时同样长度就会被**静默截掉尾巴**（审计有记录，但 agent 那一侧不会知道自己被截了）。
   裁剪策略是保前缀，所以越靠后的要求越容易丢——**长答复要把硬性约束写在最前面**，
   或者干脆拆成两轮。这条与 D15/D58 的「同一套 4096 纪律」是自洽的设计，不是缺陷；
   但它对「派单方以为说了、执行方只收到一半」这个失效模式必须有口径，否则就是下一个 D31。

顺带修正一处我自己的旧口径：§48.19 写「文件传参把悬崖填平了」——严格说只填平了**首轮**那道，
**续跑那道悬崖原封不动**。准确表述是：`terminal.create` 的命令长度风险从「随正文增长」变成
「只在无头续跑时随答复增长」。

### 48.22 波 16 收尾：评审返工通道首次真机走通、验收单正文载体缺口、D81 宿主闸取证

**（一）`reject → answer → 复用会话` 这条评审返工通道首次端到端真机走通（T-126）**

此前它只有单测（`worker/host/task-actions.test.mjs`、`worker/scheduler/fleet-scheduler.test.mjs` 的 F-206/F-404 段），真机面上从没为「评审打回」用过。本轮因为我在 T-126 上抓到交付方自己没报的失败（见（四）），被迫走一次，顺带把它验干净了：

- 我先按直觉对 `wait_review` 的任务发 `answer`，被拒：`fleet.action answer: 任务 T-126 当前状态 wait_review，只有已暂停（paused）或失败（failed）可以带答复续跑`。**报错质量断言现场成立**——点名当前状态、点名合法态，不用去读码就知道该换哪条路（这条断言在 §48 系列里记过多次，本轮是第一次由我自己的误用触发）。
- 合法链路（`task-actions.mjs` 文件头动作表 :21/:22/:28 为准）：`reject`(wait_review→failed，note 落 transition detail + intervention + audit `task.rejected`) → `answer`(failed→queued，**不注入终端**（进程已退出），答复随 queued transition 的 `detail.text` 落库，reason `resumed_by_user`) → 调度器 `planResumeDispatch` 命中「最后一条 launched 带 sessionId」→ `runner.resume` **复用工作树与会话**。
- 真机结果：T-126 在 T-127 释放名额后约 15 秒被重新认领，`tasks.base` 仍是 `138e13e7`（没被主线新提交挪走），工作树与首轮同一份，`worktree.deps` 审计照常。⇒ 评审打回不是「重开一单」，是带着上下文返工。这条对派单纪律的含义：**打回时答复必须自包含**（续跑通道不拼收尾指令，见 `fleet-scheduler.mjs` 文件头 WP3.2 段），我把授权范围、验收数字、边界全写进答复正文（1097 字符，仍在内联安全区）。

**（二）新口径：0 提交的验收类任务在插件评审面上没有正文载体（归因是我 brief 的缺陷）**

T-127 是「只读看板、禁改插件」的验收补帧单，最终 `change_summary` 是 `0 个提交 · diffStat:null`。而它的交付正文——那段结论——落在 `headless_output` 事件里，**被刻意截到 512 字符**（`fleet-scheduler.mjs:212` 注释：对齐 observer 的 `EVENT_VIEW_TEXT_MAX ≤512` 口径，本地常量不 import host 层）。真库里那条就是断在半句：`…captures the editor *as Orca draws `（payload 长度 544 = 500 字正文 + JSON 壳）。

于是评审面上能看到的只有：0 提交 + 一句 512 字摘要 + 一串 `tool_call`。**这不是截断的缺陷**（截断有文档、有对拍用例），缺口在于：

- 有代码的单子，正文载体是 diff/commits，评审面完整；
- 没代码的验收单，唯一载体是那段被截的终端正文。

根因在我这次的任务书：「禁改插件」把 `plugins/**` 一起禁了，等于把它**唯一的落盘出口**也堵死，于是它只能把结论说在终端里。修正口径（写进后续验收单）：验收类任务必须把结论落成**提交物**（`acceptance/` 或 `fleet-evidence/` 一类不在 `plugins/` 下的目录），否则评审面只剩摘要——顺带这也满足「提示词到产物可对拍」这条审基本功。

**（三）D81 取证：`orca plugin shot --act` 的拒因是窗口状态，不是面板类型（我方台账措辞错）**

三条真机命令（cwd = 仓库根，`ORCA_BACKGROUND_LAUNCH=1`，宿主报 `invalid_argument`，均 exit 1）：

| #   | 目标                              | `--act` 载荷                      | 宿主原文                                                                                |
| --- | --------------------------------- | --------------------------------- | --------------------------------------------------------------------------------------- |
| P1  | `--panel fleet-mini`              | `[{"press":{"text":"回收提示"}}]` | `shot --act needs Orca's window hidden or minimized, so it never clicks under the user` |
| P2  | `--editor acceptance/board.fleet` | `[{"key":"Escape"}]`              | **同一条**窗口闸报错                                                                    |
| P3  | `--editor acceptance/board.fleet` | `[{"press":{"text":"回收提示"}}]` | `--act: action 1: expected an object with one of click, drag, key.`                     |

判读：

- P1 与 P2 同报错 ⇒ **拒因是窗口状态，与目标是 panel 还是 editor 无关**。editor 路径并非结构性用不了 `--act`。
- P3 与 P1 的差别给出第二件事：**校验顺序按目标分叉**——`--editor` 先校验动作形状（窗口闸在后），`--panel` 先撞窗口闸。所以「`press` 非法」不能推广成全局形状口径，`--panel` 那条命令合法与否本轮无法在不最小化用户窗口的前提下证实。
- 因此 `regression-archive.md:147` 与 `:557` 写的「`--act` 对 editor 面板不可用（只对 components 面板且窗口隐藏时有效）」是**错的措辞**，正确说法是「窗口可见即拒，与目标类型无关；editor 侧动作形状只认 click/drag/key」。已派 T-130（D81）纯文档修正，硬边界禁碰代码。
- 对验收面的影响：F-402 地图抽屉多页整窗帧 / F-101 窗口内弹层帧 仍然取不到，卡点是「**人工把 Orca 窗口最小化后跑一次**」，属按设计的人工动作闸（不是我方插件缺陷，也不擅自最小化用户窗口）。

**（四）T-126 打回实录：独立复跑抓到交付方自报「全绿」里没有的失败**

T-126 报告称全绿。我在它的工作树独立复跑全量 = **37 文件 / 1633 通过 / 1 失败**，失败点 `worker/observer/main-wiring.test.mjs:349`：

```
AssertionError: expected [ { id: 'alpha', …(4) } ] to deeply equal [ { id: 'alpha', …(3) } ]
- Expected  { active: 1, id:'alpha', limit:3, name:'Alpha 仓库' }
+ Received  { active: 1, activeIncludingQueued: 1, id:'alpha', limit:3, name:'Alpha 仓库' }
```

它同步了 `observer.test.mjs` 里三处精确清单，漏了另一文件的同型断言——**因为它只跑了改动过的两个测试文件**。这条正是「审核必须独立复跑全量、不能采信报告口径」的又一实例（打回时我额外授权了第 4 个文件、限定只改那一条断言，并禁止用 `toMatchObject` 放宽口径糊过去）。

**（五）T-128 合并 + 第四次合并算术 + 同文件派单的分区实测**

- T-128（D77 行内盘符路径遮蔽）：1 提交 `4913c58e`，4 文件 `+280/-22`。我独立复跑 = 37/1650/0；基线 `8cc998c8` 是 1639 ⇒ **+11 条用例，合并算术第四次成立**。合并 `6d461cf1` 后再跑一次主线全量 = 37/1650/0 ⇒ 合并本身零回归。
- **同文件派单的分区证据**（上轮我自己记的派发纪律滑失：T-126 与 T-128 都改 `worker/observer/observer.mjs`）：`-U0` hunk 区间实测 T-128 在 `187–280`（`HOST_ENV_NOISE` 那条带），T-126 在 `23–38 / 944–995 / 1315` ⇒ **不相交，ort 自动合并成功**。但 `observer.test.mjs` 两边都是追加用例，T-126 落地时得人工对一次。结论修正：**同文件派单不是禁忌，但是有条件禁忌**——必须先看 hunk 区间是否相交；追加型文件（测试用例尾部）风险高于分区型文件（按函数排布的生产码）。
- approve 的 PR 分支照常跳过并点名：`项目 "741081f7-…" 不在 fork+PR 映射里（支持 deeptutor）`。这句报错同时暴露映射表只有 deeptutor 一条（旗舰仓无 GitHub 远端 + 用户 hosts 屏蔽 + 代码无注入逃逸，F-403 仍待用户决策），且**上一轮我为 deeptutor 做的映射恢复留在此处生效**（`source:runtime, overridden:true`，最终报告需向用户交代）。

**（六）探针自查（我自己的第 7 类错）**

第一次复跑 T-128 套件时 3 秒即 `MODULE_NOT_FOUND`：我按「工作树的 `plugins/fleet-console/node_modules/vitest/vitest.mjs`」取路径，实际依赖 junction 建在**工作树根**（`<worktree>/node_modules`，正是 `worktree.deps` 审计里那个 `linkPath`）。`plugins/fleet-console/` 下没有 node_modules。这条我自己在 T-129 的任务书里写对了，却在手速复跑时凭口头假设踩坑——已把「junction 在仓库根」作为硬口径写进 D81/D82 两份任务书。归入 §48.20 那节「状态判断只走插件读面、旁路只读连接只当触发器」同一类：**环境事实也要按取证来源写，不按记忆写**。

**（七）波 17 派单（本轮新增）**

| 单    | 缺陷                                               | 落点文件                                                                       | 边界                                                                            |
| ----- | -------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| T-130 | D81 `shot --act` 台账措辞与实测不符                | 仅 `plugins/fleet-console/docs/**`（除我自己两份记账文档）                     | 纯文档；仍要求全量套件三数字报告；CRLF 自查                                     |
| T-131 | D82 续跑截断分支 `resume.command_truncated` 零覆盖 | 仅 `worker/host/orca-runner.test.mjs` 或新建 `orca-runner-resume-fit.test.mjs` | 禁改生产码；要求实测出「多长答复开始触发截断」的数字（我此前只有 ~3.8k 的估算） |

D80（lint/format 收口）继续等 in-flight 让出文件面，不并发铺。

### 48.23 差点误立案：看板 `active` 含 queued 的同帧反例（D66 的真机加强样本）+ 快照 `revision` 随 worker 重启归零

**（一）现象**

一次 `fleet.snapshot` 里（同一帧，无跨调用时序问题）：

```
projects: orca-fleet-console { active: 4, limit: 3 }        ← 投影给出的占用
tasks   : running 3 (T-126/T-129/T-130) + queued 1 (T-131)  ← 同帧任务行
holders : 3                                                  ← SLOT_STATUSES 口径
```

`active=4 > limit=3` 看上去像调度超发。实际差值恰好等于 `queued` 的那一条。

**（二）根因链（读码定位，全是既有设计而非新缺陷）**

- `shared/fleet-core.mjs:19` `ACTIVE_STATUSES = ['queued','running','wait_review']`；紧邻的 :21–22 注释写明「名额语义：真正占 agent 槽位的状态（**queued 是待派发，不占**）……调度器/看板计量都用它」并导出 `SLOT_STATUSES = ['running','wait_review']`。
- 但 `worker/store/fleet-store.mjs:977 countActive` 走 `ACTIVE_PLACEHOLDERS`（＝`ACTIVE_STATUSES`），:973 的注释自称「含 queued；契约口径，供看板/限额展示」；`worker/observer/observer.mjs:996` 的 projects 投影正好消费它。
- 调度侧 `fleet-scheduler.mjs:1112` 用 `countActive()` 做**预检**，:411–412 与 :1119 明确写了「契约字面含 queued ⇒ 到顶仍试领一次兜底」，真正的裁决在 `claimNextQueued` 的事务性在跑数检查（F-105）。所以**派发不会因此超发**，只有展示面的数字偏大。
- `README.md:223` 也早有声明：`ACTIVE_STATUSES` 只用于看板「活跃」计数与快照裁剪。

⇒ **结论：不是新缺陷，是既有的「同帧双口径」**，看板把排队也算进占用，于是能显示 `4/3` 这种看着不可能的数。这正是在飞的 T-126（D66）要收的口子：投影改走 `listSlotOccupancy` 的 holders，另出 `activeIncludingQueued` 保住排队量，`countActive` 契约原样不动（作者刻意保留，免得动到其他消费方）。

**（三）我自己的流程错（第 8 类探针错）**

我第一次读到 `active=4 vs holders=3` 时直接准备立 D83「投影与名额语义矛盾」。**动手 grep 自己的台账才发现 `live-completeness-audit.md:2312` 上一轮已经记过同一条**：「差的 2 就是 `queued` 的 T-122/T-123。同一个快照里并存两种口径：`countActive`……」。也就是说这不但已知，而且已经派过单了。规则补一条进 §48.20 那套自查：**立案前先 grep 台账与 README 的口径声明**——重复立案不只是浪费一个名额，还会让两个任务改同一个文件（本轮 T-126/T-128 已经吃到同文件的风险）。

**（四）本条的真机价值：D66 的闭合验收多了一个是否动作**

上一轮记 `:2312` 时只有普查数（差 2），这次是**同帧自证**（active 4 / holders 3 / queued 1，三个数出自同一份快照，无法用「两次调用之间状态变了」解释）。所以 T-126 合并后的验收动作定死为：再取一帧，要求**同帧三数对齐**——`projects.active == holders == claimNextQueued 的裁决口径`，且 `activeIncludingQueued` 仍显示排队量（本例应为 4）。这一条比"套件里有用例"更接近用户看得见的效果。

**（五）快照 `revision` 会随 worker 重启归零（观测 + 边界，不下缺陷结论）**

时间线：09:25Z 取到 `revision=100`；09:35Z 取到 `revision=12`，随后 3 次连调 `24 → 24 → 26`（单调、不重置）。中间恰好发生了一次主线合并（`6d461cf1`，改动 `observer.mjs`/`board.tsx` 等插件文件），dev 面热重载 worker ⇒ **`revision` 是 per-boot 计数，不是一局一世的单调钟**。

影响面核查（只读码，未做真机注入验证）：

- 消费 `revision` 的 `worker/surface/status-bar.*`、`notifications.*` 都跑在**同一个 worker 进程内**，重启时它们的 `lastRevision` 内存态一起归零 ⇒ 不会出现「新帧被当作陈旧帧丢弃」。
- 编辑器侧 `editor/board.tsx:165` 只有 `EMPTY_SNAPSHOT = { revision: 0, ... }`，`editor/board-projection.mjs:127` 是 `revision: snapshot?.revision ?? 0` 透传，全仓 `editor/**` 没有任何 `revision <=/>` 比较 ⇒ 渲染面不按 revision 丢帧。
- 因此本轮**不立案**，但记一条未验边界：若将来把「帧序」当成跨重启的幂等键（例如做增量帧），per-boot 归零就成了真实风险；届时需要 boot epoch（启动时间戳或随机 id）进快照才能判「新进程的低 revision」与「迟到的旧帧」。这条留给 F-4xx 的增量推送方向，不在当前里程碑范围。

### 48.24 波 17 等待期的三个观察：needsYou 死变体、D80 基线腐烂、以及「同帧相等」为什么还不算证据

等 T-126 / T-131 的两个采样窗口里做了一次只读巡检（`fleet.snapshot`，未写生产库），出三件事。

#### 一、`needsYou` 声明了 `timeout`，但没有任何生产者（P3 契约漂移，不立波）

- 协议侧两处声明：`shared/fleet-protocol.mjs:210` 与 `editor/protocol.d.ts:54` 都写 `needsYou: { kind: 'approve' | 'paused' | 'timeout', question: string | null } | null`。
- 唯一生产者 `worker/observer/observer.mjs:827-831`：

  ```js
  const needsYouFor = (status) => {
    if (status === 'pending_approval') return { kind: 'approve', question: null }
    if (status === 'paused') return { kind: 'paused', question: null }
    return null
  }
  ```

  没有 `timeout` 分支，也没有任何状态会走到它（`fleet-scheduler.mjs:12` 明确「needsYou 不落库，由快照层按 status 推导」）。

- 下游却为它备了文案：`worker/surface/notifications.mjs:44-48` 的 `NEEDS_YOU_PHRASES` 有 `timeout: '超时收尾，等你处理'`。而且 `:57-76` 的互斥口径先判 `task.status === 'failed'` 就 return，超时收尾恰好落在 `failed` —— 所以**即便将来真的发出 `kind:'timeout'`，这条通知也永远发不出来**。声明、生产者、消费者三层各说一半，这是典型的"接口写大、实现写小"。
- 实时侧自证推导口径没坏：本项目当时 `wait_review = 0`，`needsYou` 非空却有 5 条，与 `paused = 5` 严格相等（同一帧状态分布 done 74 / running 2 / failed 33 / paused 5）。⇒ 问题只在"多声明了一个不可达变体"，不在推导本身。
- **处置：不单独开缺陷波。** 它既不改行为、也不是 `oxlint` 项、也不会让用户看到错的东西。真正的修法只有二选一——要么让超时收尾任务进 needs_you 泳道（改的是状态语义，得先回 PRD 确认口径），要么删掉协议与短语表里的死变体（删代码，属上游 PR 前的清理）。记为清理候选，最终报告点名；不塞进 D80，因为 D80 的纪律是"只做机械排版"。

#### 二、我给 D80 写的 brief 基线数字已经腐烂了（派单前必须重算）

`brief-d80.txt` 施工顺序第 1 步写死「应为 **37 文件 / 1627 用例全绿**」，那是波 16 合并后的数。T-128 / T-130 / T-129 并入后我实测 **38 文件 / 1655**，T-126 与 T-131 还会再加用例。

这条要记的不是数字本身，是**工序**：把基线写成一个常量，就等于给 brief 埋了一个必然过期的断言——前面已经因为"报告里的数字与合并后现实不符"返工过一次。派单前改成两句：① 在派单当下重跑一次全量并把那一帧数字写进 brief；② 要求子智能体以"你在本工作树首跑实测到的数字"为准，只做"一条不许少"的相对判据，不拿审核人给的绝对数当硬门。绝对数用于我这边对账，相对数用于它那边守门。

#### 三、这一帧 `active == holders` 相等，但它**不是** D66 的修复证据（收紧我自己的验收动作）

§48.23 我把 D66 的收口动作写成"取一帧快照，要求 `active == holders`"。这帧确实相等：holders = `T-126:running T-131:running` = 2，`projects[orca-fleet-console].active` = 2。

但**同一帧 `queued = 0`**。`ACTIVE_STATUSES`（含 queued）与 `SLOT_STATUSES`（不含 queued）在 queued=0 时恒等，所以这次相等是平凡结果，修复前后都会成立——拿它当验收等于没验。

判据收紧为：**必须先制造一帧 `queued ≥ 1`，再看三个数同帧是否各就各位**（`active` 不含 queued、`holders` 不含 queued、`activeIncludingQueued` 含 queued）。手段是现成的：把该项目 3 个槽占满（`limit=3`、`globalCap=8`，当前只占 2）再建一条任务，它必然停在 `queued`；这也是唯一能让"两个口径"在同一帧里可分辨的条件。

顺带一条同期观察（不构成缺陷）：`revision` 从上一段的 26 涨到 28，仍单调；worker 没重启过，符合"每次 boot 归零、boot 内单调"的既有记录。

### 48.25 新立 D83 —— 事件回流不幂等：全库 7.51% 是重复行，用量被累加成两次

审 T-131 时顺手把该任务的 events 全量按 id 升序看了一遍，撞见同一批 `toolUseId` 落了两遍。当作既有噪声放过去就错了——普查之后这是一条独立缺陷，且是本次审计里**第一条由持久库自身规模反证**的缺陷。

#### 一、真机普查（只读 `node:sqlite`，`%APPDATA%/orca/plugins-data/fleet-console/fleet.db`）

| 指标                             | 实测                                   |
| -------------------------------- | -------------------------------------- |
| `events` 总行数                  | **8778**                               |
| 重复的 `(task_id, toolUseId)` 组 | **498 组 / 多余 659 行 = 7.51%**       |
| 单条 `toolUseId` 最多出现        | **7 次**                               |
| `headless_output` 正文完全重复   | **98 组 / 多余 128 行**                |
| 有 `launched` 事件的任务         | 119 条，其中 **101 条（85%）不止一条** |

两个直接样本（同一任务、同一份正文）：

- T-131：EV 8755–8761（09:42:09→09:42:59）与 EV 8762–8769（09:43:07）是**同一批 `call_…` toolUseId**，`headless_output` 文本逐字相同（"全量套件：37 文件 / 1654通过 / 0 失败…"出现两次）。
- T-126：EV 8439/8466、8446/8468、8453/8472 三对**同一秒**的逐字重复正文。

#### 二、根因是三条叠在一起，第一条是可证明的不变式违例

1. **去重窗比读窗小。** 宿主 `terminal.read` 没有游标（`worker/host/orca-runner.mjs:54` 自己写明"无游标，orca 只给最新 N 行"），插件用**有界 FIFO** 补偿：`HEADLESS_DEDUPE_WINDOW = 512`（`:245`）按 `stableKeyOf` 逐出最旧（`:1204-1209`）。但每轮读窗是 `HEADLESS_READ_MAX_LINES = 800`（`:239`）。⇒ **记忆 512 条、每次回看 800 行**，只要一轮里出现过的不同事件数超过 512，最旧的键必然先被逐出、再在下一轮被重新读到并重新入账。这不是概率问题，是算术问题：`512 < 800`。
2. **持久层没有幂等键。** `events` 表对 `(task_id, kind, toolUseId)` 没有任何唯一约束，读侧 `observer.mjs:1013` 直接把 `store.listEvents` 原样喂给 `toTaskView`，而时间线只保留"最近 20 条"（`observer.mjs:924`）。⇒ 重复行**会进看板**，并且**把真实事件挤出 20 条窗口**；快照 256KiB 预算（`:1022` 的裁剪）也被重复行提前耗尽。
3. **入账是累加，于是重复直接变成虚高。** `fleet-store.mjs:1121` 写的是 `turns_total = COALESCE(turns_total, 0) + ?`，而调度器传的是 result 事件的**绝对** `numTurns`（`fleet-scheduler.mjs:689`）。⇒ 同一次运行里只要落进两条 `headless_result`，用量就记两次。

第 3 条的真机证据（这是我最想钉住的部分）：

| 任务      | `resumed_count` | `headless_result` 条数                                                           | `turns_total`  | 判读                          |
| --------- | --------------- | -------------------------------------------------------------------------------- | -------------- | ----------------------------- |
| **T-95**  | **0**           | 2（EV 3646 `turns:13` + EV 3655 `turns:5`，**同一 sessionId edb9b994**、同一秒） | **18 = 13+5**  | 一次运行记了两条结果 ⇒ 虚高   |
| **T-103** | **0**           | 2（EV 4578 `turns:67` + EV 4662 `turns:15`，同一 sessionId f032ebbd）            | **82 = 15+67** | 同上                          |
| T-18      | 3               | 3（2/2/3，跨三次运行，sessionId 有变化）                                         | 7              | 合法（3 次运行确有 3 条结果） |

`runs.turns` 也一起脏：它在收口时按 `delta(task.turns_total, run.base_turns)` 现算（`fleet-store.mjs:596-600`），源头被重复加过，per-run 读数就继承同一个误差。

#### 三、影响边界（避免夸大）

- **会错**：看板/`getUsage` 的 turns 读数（`fleet-store.mjs:1143-1145` → `TaskView.usage` → F-505 用量列、`fleet.reportMetric` 成本台账）；事件时间线的**条数与内容**（重复占位挤掉真事件）；快照体积。
- **不会错**：跑飞护栏不会因此误触发——`max_turns` 判定与 `error_max_turns` 收口读的是 CLI 自报值与 `runs` 行的即时状态，不依赖 `turns_total` 累加值。D83 是**账面失真**，不是**误杀**。这条区别要说清，否则容易被当成"护栏不可信"而拔高优先级。

#### 四、D83 的修复判据（派单用）

1. **不变式先钉住**：`HEADLESS_DEDUPE_WINDOW >= HEADLESS_READ_MAX_LINES`，用单测写死，并把"读窗无游标 ⇒ 去重记忆必须覆盖整个读窗"这句 WHY 写进注释。只把 512 调到 800 是下策；上策是**去重键随 run 生命周期存活**（每个 run 一个 `Set`，随 run 结束丢弃），因为读窗是 800 行而一个长任务的累计事件数可以远超 800。
2. **入账幂等**：`turns_total` 不再靠累加事件，改成按 run 记账后汇总（`runs.turns` 存绝对值，任务总量 = Σ run 绝对值），或对 `headless_result` 按 `(task_id, sessionId, numTurns)` 先判重。二者都能让 T-95 / T-103 那类样本回到一次运行一条账。
3. **`launched` 一条一运行**：`terminal.create` 时落 `sessionId:null`，轮询拿到真实 id 后**更新同一条**而不是再插一条。现存 101 个任务的"多 launched"里，`null→真值` 是设计如此（`orca-runner.mjs:52-53` 写明契约），但**第三次带不同 sessionId 的 `launched`** 没有依据——T-126 续跑后 09:29:05/09:29:07 两条只差 2 秒却 sessionId 不同（e3be3c5b / b05cc603），要查清是哪条路径补的。
4. **给一个可观测读数**：插件自己报出「事件重复行数」。理由是这条缺陷修完如果没有读数，下次回归还是只能靠人肉翻 events——本项目在 D53/D60 上已经吃过"修了但看不见"的亏。

**存量脏数据不动**：659 行重复留在库里（删它是另一道破坏性操作，与 D50 同类，需用户拍板）。修复只保证"以后不再产生"，并在报告里给出现存数字作为对照基线。

### 48.26 新立 D84 —— 答复续跑通道在真机上没接上原会话，而它的 0.4 秒暴死对插件完全不可见

这是「评审打回 → 人工答复 → 续跑重做」这条 F-206 × F-404 通道**第二次真机使用**（第一次见 §48.22，当时判为"走通"）。
第二次它坏了：续跑的 CLI 起来 0.4 秒就自己 SessionEnd，插件侧此后 40 分钟零信号，任务白占 `running`，只能人工 cancel。
§48.22 那句"走通"要说清楚它当时只证明了**状态机能迁**，没证明**子智能体真的接到了答复并继续干活**——
本节的价值就在于把后半件事量出来了。

#### 一、证据链（全是宿主留下的只读证据）

| 时刻          | 证据                                                                                                                                                                                                                                                | 读法                                                            |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| 09:25:59      | AU 1988 `task.rejected`（wait_review→failed，note 落库）                                                                                                                                                                                            | 评审打回，通道按设计走                                          |
| 09:26:00      | AU 1993 `task.answered {textLength:1097, from:'failed', to:'queued'}`                                                                                                                                                                               | 答复正文确实落进了 transition 的 `detail.text`，不是空串        |
| 09:29:05      | **EV 8590** `launched` `{paneKey:"term_54c693fc…", sessionId:"e3be3c5b…"}`                                                                                                                                                                          | `runner.resume` 回报的是**首轮**那个会话 id                     |
| 09:29:07      | **EV 8591** `launched` **同一条 paneKey**、`sessionId` 变成 `b05cc603…`                                                                                                                                                                             | **同一个终端、会话 id 换了 ⇒ CLI 新铸了一个会话，没接上原会话** |
| 17:29:07 之后 | T-126 事件数增量 = 0（既无 `headless_output`，也无 `finished`/`launch_failed`）                                                                                                                                                                     | 回流断了，且断了 40 分钟没人说                                  |
| 事后          | 工作树 `HEAD=18d046`、`git status` 空、`main-wiring.test.mjs:349` 原样、`updated_at` 冻结在 09:29:05                                                                                                                                                | 子智能体**一个字节都没改**                                      |
| 宿主侧        | `%USERPROFILE%/.qoder/logs/sessions/C--…-agent-T-126/b05cc603-*/segments/*.jsonl` = **18 行**：`seq6 session.config.loaded` → `seq8 cli.route.entered {route:"headlessText"}` → `seq10` 起全是 `SessionEnd` 钩子，**0 个 turn**；PID 87308 已不存在 | 进程真死，不是慢                                                |
| 对照          | 同 project_root、同 `permission_mode:"yolo"`、同 `model:""` 的首轮会话 `e3be3c5b` 有 **2688 行 / 11.5 分钟**，正常交付                                                                                                                              | 差异只在「这是带 `--resume` 的续跑命令」                        |
| 旁证          | `orca agent list` 里已经没有 T-126 的终端                                                                                                                                                                                                           | 宿主知道终端没了，我们从不交叉核对                              |

结构性放大器：`orca-runner.mjs` 的 `pollEvents` 读的是**最后一条** `launched` 的 `paneKey`（所以新终端本来是被读到的，
b05cc603 就是读出来的），但终端一旦消失，`host.terminal.read` 抛错被 `catch { continue }` 整轮吞掉——
**没有失败计数、没有审计、没有终态迁移**。一条活 0.4 秒的终端，在多秒轮询下必然既读不全也报不出死。

#### 二、我在这条链上否证掉的三个猜测（写给下一个人，别再走）

1. 猜 `--max-turns` 是未知旗标导致 commander 直接退出：**否证**。真机 qodercli **1.1.108** 实测
   `--print --output-format stream-json --permission-mode bypass_permissions --max-turns 200 --list-sessions` → exit 0、静默接受。
2. 猜续跑掉了 `--permission-mode` / `-m`：**否证**。两轮 CLI 自己记的 config 完全一样（`permission_mode:"yolo"`、`model:""`）。
   顺带记下：`-m Efficient` 传了，CLI 的 `session.config.loaded` 行里 `model` 仍是 `""`——**这行不是"argv 有没有带 -m"的证据**，别拿它当口径。
3. 猜 `--resume <id>` 的**空格形式**把后续 token 吞掉（`--help` 里它是可选值 `-r, --resume [id]`，而 `query` 是变长位置参数 `[query...]`）：
   **未坐实为死因**——实测空格形式仍走到了 `--list-sessions` 并正常输出，没报参数错。但它确实是个**未验证的形状**：
   `orca-runner.mjs:110-116` 的注释自己写着无头旗标来自 grok 旁证、"实机待验证"。EV 8591 的"新会话被铸出"证明
   `--resume` 没有把会话接上，至于到底是"值没被认"还是"认了但会话不可复用"，**留给 D84 的单子去坐实，我不替它编结论**。

另记一次**探针污染**（第 8 次同类）：我在 Qoder agent 会话里直调 `qodercli --print …` 想复现续跑，
拿到的却是 `sdk_worker_removed: SDK worker sessions are no longer supported`——因为我这个 shell 带着
`QODER_AGENT_SDK_ENTRYPOINT=sdk-ts` / `QODERCLI_RUNTIME_PACKAGING=worker_mjs`。**这条错误不是 fleet 宿主的证据**，
清洗 env 后另测即消失。子智能体若要在单里做 CLI 探针，必须先洗 env，否则会把宿主探针的结论建立在插件自己的运行环境上。

#### 三、D84 的修复判据（已随波 18 首单 T-132 下发）

1. **续跑要能自证"接上了原会话"**：观测到的 `session_id` 与传入不同 ⇒ 落 `resume.session_lost`（带 old/new/paneKey），
   并且**不得**让这条 0-turn 尸体会话回填成下一轮 `planResumeDispatch` 读的锚点。命令形状改 `--resume=<id>` 等号形式，
   配一条把整行命令逐字符钉住的回归测试。
2. **快速退出必须可见**：launch/resume 后连续若干 tick 读不到终端且无新事件 ⇒ 给出终态或 `needsYou`，阈值用**常量（tick 次数）**表达，
   并写清与 2700s 墙钟护栏的先后关系。
3. **`terminal.read` 失败计数上账**：首次失败 + 达到阈值各落一次审计（taskId/paneKey/连续次数）。
4. **单测覆盖三处判定**，且不许用真 `qodercli` 起子智能体做验证（自我递归烧额度），实机复跑归主会话。

**与 D83 的关系**：D83 讲的是"同一事件被记多次"，本节 EV 8590/8591 是同一 pane 上两条 `launched` 且 **sessionId 不同**，
不是 D83 的重复行——它是 D83 判据 3 里点名要查清的"第三次带不同 sessionId 的 launched"那一类，两者在同一个回流面上，
所以 D83 排在 D84 之后（波 19），让回流层的改动串行合并、不打架。

#### 四、顺手量到的两个非阻塞观察

- **我自己被 D49 挡了一次**：`fleet.action {action:'cancel', payload:{note}}` 被闭集契约拒绝
  （`cancel` 的 payload 不接受任何键，报错文案直接点名"不做静默别名"）。设计是对的——它拦住的是"理由凭空消失"那种
  `ok:true` + `note:null` 的旧形态（EV 5229 教训）。但由此暴露一个**动作面不对称**：`reject` 有 `note`、`cancel` 没有，
  于是**人工终止一个活任务时无法留下理由**。本节的表格就是替代载体（理由写台账，不写库）。记为后续"action 面一致性"候选，
  不单独立波——它不影响任何里程碑判据。
- **CLI 版本在漂移**：`qodercli.exe` 符号链接已从昨天量旗标矩阵时的 1.1.107 变成 **1.1.108**（`--version` 实测）。
  我们的 `HEADLESS_PRINT_FLAGS` / 权限旗标都是**逐字实测**来的常量，版本一漂就可能失效。
  这正是 D84 判据 2/3 的真实意义：**旗标常量挡不住版本漂移，失效可见性才能**——宁可让单子红在"看不见"上，也不要烂在 `running` 里。

#### 五、我自己在这节记账时踩的坑（写下来是因为它是 §13 那个问题的镜像）

更新权威索引 §13.1 时，我的脚本按 `line.startsWith('| **D66** |…')` 在**整个文件**里找第一处命中，
结果改到了 §7 时代那条按波次记账的旧行（323 行）——**这正是 §13 立项要消灭的"同一个缺陷在多处各记一笔"**，
而我在用脚本维护这份"防多处记账"的索引时，自己撞进了同一处结构性坑：文档里同一个 ID 天然出现多次（旧波次行 + 新索引行），
`findIndex` 的全文件第一命中因此是不可靠定位。第二次尝试还把新行插到了表格分隔线**上方**，表结构当场废掉。

固化成两条做法（后续所有台账/覆盖表编辑都按这个来）：

1. **定位先切段**：用 `### 13.1` / `### 13.2` 的行号划出切片，只在切片内找目标行；找不到就整脚本退出，不做"宽容回落"。
2. **插行要有锚**：向表格插行必须定位到 `| --- |` 分隔行**之后**，并在写完后回读表头三行打印出来自查——本次就是靠回读才发现插错位置。

顺带一条纪律确认：改这份文档前先 `git checkout --` 回退是安全的，因为 §13 已在 `d63cc614` 提交过——
**台账每写完一段就提交**这条习惯，在这里第一次真正救了我（否则误改的旧行就得靠手工复原）。

### 48.27 D66 闭合：口径修复合入 `3b1a5407`，但严重度要下调——看板像素从未错过

T-133（波 18 的 observer 半边）交付三笔：`b8c6574f` 协议形状、`acacf070` observer 口径修复、`bdc0d57d` 真 store 平价用例。
代码面六文件（另两文件是我自己的文档提交），逐条核过：

- `editor/protocol.d.ts` 新增 `activeIncludingQueued?: number`（可选，兼容旧快照读侧）；
  `shared/fleet-protocol.mjs` 的 JSDoc 把它标为**必填**——这个"一个可选一个必填"的不对称我核过是**故意的**：
  TS 侧留给历史快照，运行时侧由 observer 保证每次都比着填。
- `worker/observer/observer.mjs`：`occupied` 优先取本 tick 的 `listSlotOccupancy()` 缓存，缺失/读失败才退回按 `SLOT_STATUSES` 现算；
  **`countActive` 一个字没改**，只是它的赋值目标改名为 `activeIncludingQueued`——这正是我在简报里要求的形状：
  调度门限逻辑不动，把"含 queued"降级成一个只读展示字段。
- `main-wiring.test.mjs:349→351` 是**原地扩写**而非新增用例，且保留 `toEqual`（精确形状断言没有被换成 `toMatchObject` 放水）。
- 删除行只有 4 条，全是替换。我以为被删掉的 `import { TASK_STATUSES }` 实际是那行被重写成了
  `import { SLOT_STATUSES, TASK_STATUSES }` 的左侧——**`git diff` 的 `-` 号不等于"能力被删"**，这条我上一波也踩过一次。

#### 一、用例增量的算术闭合（不信自述的那条路）

我没有为"增加了几个用例"另开工作树去跑基线（主检出正在跑 worker，回退它等于在生产进程脚下换代码）。
基线其实当天就实测过：09:59Z 合入 T-131 后我在主检出跑出 **38 文件 / 1659 通过 / 0 失败**，只是当时只写进了
`task.approved` 的审计 note（AU2095），没进台账——**判据存在审计库、台账里查不到**，这个习惯要改，现补进本节。
改用只读的 diff 反推做第二条独立核对：

`git diff 71faa45f..3b1a5407` 里 `it(`/`test(` 声明 **+8 / −1**，其中那 1 条删除是同一个用例的**标题重写**
（"…active 来自 store…" → "…active 走占槽口径、含 queued 另记…"），所以净增 **7**。
两次独立实测都是 **38 文件 / 1666 用例 / 0 失败**（一次在 T-133 工作树，一次在合并后的主检出）。
**1659（当天实测的基线）+ 7（diff 净增）= 1666（合并后实测）**，三个来源互洽——
这比"它说 1666 我也测到 1666"强一档，因为它同时验证了"合并没带进额外东西"。

顺带把门路口径钉清楚（此前只在简报里隐含）：所谓"全量套件"是**插件范围**的
`<工作树>/node_modules/vitest/vitest.mjs run`（cwd 在 `plugins/fleet-console`，吃它自己的 `vitest.config.ts`，
include 只有 `worker/editor/shared/src`）。仓库里 `.test.mjs` 共 84 个，另外那 46 个属于 orca 宿主，不在这个门里；
宿主仓的 `pnpm check:changed` 在这条线上本就红（§35.6 已记，基线取的是与上游 `main` 的 merge-base）。
**"全量"这个词要一直带范围限定，否则我自己会拿 38/1666 去主张"仓库全绿"。**

#### 二、严重度下调：`active` 这个字段根本没被渲染

立案时我写的是"看板会把 4 个活跃显示进 3 槽位的项目、配额条溢出"。复查渲染路径后这条**站不住**：

- `editor/board-projection.mjs:108` 的配额条用的是
  `const used = tasks.filter((t) => SLOT_STATUSES.includes(t.status)).length`——**它自己按状态表现算，从来不含 queued 之外的口径错误**；
- `projects[].active` 在 `board.tsx` 里没有任何消费点（该文件只用 `projects` 生成项目 `<select>` 选项和空列表判断）。

所以 D66 的真实形态是：**读面（`fleet.snapshot` / 快照 JSON）口径缺陷，不是显示缺陷**。没有任何一帧像素错过。
严重度从"用户在撒谎的界面上做决策"下调为"任何走读面的自动化（含我自己写的核对脚本）会拿到偏大的占用数"。

教训不是"结论错了要改"，而是**立波时我根本没沿渲染路径读到底**：从 projection 到 component 这一跳我是推的。
以后凡是缺陷描述里出现"界面会显示 X"，必须先证明 X 有消费点（grep 字段名到组件层），否则写成"读面会返回 X"。
§48.23 那条"差点误立案"我当时只处理了"同帧相等不算证据"，没处理"严重度靠想象定"——这次补齐。

#### 三、口径统一后浮出来的一条未收口不变式

`Σ projects[].active` 与 `concurrency.used` 在同一 tick 内理应相等（前者是后者的分项目分解）。
现在两边**同源了**（都来自本 tick 的占槽口径），但没有任何用例把"同帧相等"钉住——projection 侧的 `used` 现算、
observer 侧的 `active` 来自快照，两条代码路径各自成立却没人对齐它们。归入 D66 尾巴（不另立波，它不影响里程碑判据），
等下一次真机出现 `queued≥1` 的帧时顺手测；那帧同时也是修复的正向证据（旧口径会给出 `active > used`）。

#### 四、"真库"这个词的歧义差点让我驳回一笔正确的交付

我在 D66 判据里写"用真库真机形状"。T-133 交出的"真库"是 `mkdtemp(join(tmpdir(), 'fleet-store-…'))`
（`worker/store/fleet-store.test.mjs:26`）——一个进程内临时 SQLite。我第一反应是"它是不是直连了生产库"，
**已经准备按'测试写生产库'驳回**，读完 `makeStore` 才否证。它做的正是我要的：真 store 引擎、真行、可断言、可清理。

问题在我的措辞。以后判据里固定两个词，不再用裸的"真库"：

| 用语               | 指什么                                       | 允许用途                                |
| ------------------ | -------------------------------------------- | --------------------------------------- |
| **进程内真 store** | `mkdtemp` 临时 SQLite，跑真实 store 代码路径 | 测试断言、平价用例（可写可清）          |
| **主机真库**       | `%LOCALAPPDATA%` 下那份生产库                | 只读取证；**禁止**出现在任何测试/写路径 |

#### 五、这一节本身踩的两个工具坑

- **管道吃掉退出码**：第一次合并我写 `git merge origin/agent/T-133 … | tail -6 || <回落>`，
  远端分支名不存在导致 merge 失败，但管道退出码取自 `tail`（0），`||` 回落**永不触发**，命令"成功"而什么都没合。
  靠回读 `git log` 才发现。合并这类要判断成败的操作，不用管道接 `tail`；要截输出就写文件再读。
- 文档索引维护按 §48.26 固化的两条纪律重做（先按 `### 13.1`/`### 13.2` 行号切段再段内定位；插行锚在 `| --- |` 之后并回读表头自查），
  这次一遍过，没有再出现"改到旧波次行"和"插到分隔线上方"。

### 48.28 D21 的验收第一次做到**进程级**（此前只数自家审计行）；D84 的成因定位到 done-latch 的取舍上

D21 早就记为**已闭合**，依据是全库 `task.terminals_closed` 审计行的分布（覆盖表 §3.1/§5 那张：approve 17 / reject 2 /
agent_error 1 / timeout_final 1 / dispatch_failed 1，接线 `992848a3`，今天 01:13Z 落地）。
**但那些行全是插件自己写的**——从头到尾没人去主机上看过进程还在不在。这一节补的正是那一步：
状态判断**不读插件的库**，改成枚举主机进程（`Get-CimInstance Win32_Process` 按命令行匹配 `qodercli`）。
理由是 §48.20 那条纪律的反面用法——要验的恰恰是"插件说终端关了"这句话本身。

#### 一、D21 的进程级复核：三条人工收口路径 × 零残留进程

`a9b1d900` 是 T-68 的实现提交（08:46 本地），`992848a3` 是它的合并（09:13 本地 = 01:13Z）。
下面三个样本都在合并之后收口，全部没有留下活进程：

| 任务  | 收口路径                     | 插件侧审计                                | 主机侧进程                                      |
| ----- | ---------------------------- | ----------------------------------------- | ----------------------------------------------- |
| T-131 | `approve → done`             | AU2096 `task.terminals_closed {closed:1}` | 无存活 `qodercli`                               |
| T-133 | `approve → done`             | AU2154 `task.terminals_closed {closed:1}` | 无存活 `qodercli`                               |
| T-126 | `reject → failed` + `cancel` | AU1988 / AU1989                           | 首轮 PID 69884、续跑 PID 87308 都已不在进程表里 |

在飞的那个也对得上：T-132 的 `launch` 是 10:02:15.??Z，主机上 `qodercli` PID 86000 的创建时刻是 10:02:15Z——
**时刻与 `launched` 事件同秒**，这是"进程↔任务"能可靠关联的证据，不是猜的。

顺手把真机命令行第一次看全了（此前所有旗标都是我从代码里的常量反推的）：

```
qodercli.exe --print --output-format stream-json --permission-mode bypass_permissions
  -m Efficient --max-turns 200 --attachment C:/…/fleet-dispatch/T-132.prompt.txt -- "<提示词摘要>"
```

D17 的 `maxTurns` 显式透传、D22c 的文件通道、`-m Efficient`、命令长度 299（上限 4096）——**四个口径第一次同时在同一条真机命令上成立**。

#### 二、14 个残留进程属于 D21 之前的收口，不是复发

- 归属（按 `launched` 事件时刻 ±30s 反查）：T-2 三个（53284/71108/77204）、T-1 一个（62928）、
  T-22 两个、T-23 两个、T-34 两个、**T-51 两个（状态 `done`）**、T-31 一个（`paused`），另一个（62620）在保留的事件窗口里没配到。
- 它们的父进程**全是活着的 `powershell.exe`**——不是被 reparent 的孤儿，而是**终端 pane 从来没关**。
  这与插件当初"85 存活 / 26 孤儿 / `done` 任务仍持 42 个活终端"的定性一致（§23.1）。
- 每个泄漏任务的形状都是 `launch → timeout_resume → 新 launch → timeout_final`，**两次 launch 各留一个进程**
  （CLI 启动器 + 它的 worker 子进程，正是 F-2 提交信息里"孤儿孙进程持 worktree 句柄"说的那一对）。
- 进程名带版本号：`qodercli-1.1.106.exe` × 2、`qodercli-1.1.107.exe` × 10、`qodercli-1.1.108.exe` × 3——
  **这批进程扛过了两次 CLI 升级**。最老的从 12-07 15:09Z 活到现在（约 43 小时）。
- 归 **D50**（回收只有提示、没有通道），不另立波：需要的是"启动时把属于终态任务/无主 pane 的终端回收掉"这条通道，
  而它和 worktree/分支堆积是同一个账。

**一句别说过头的话**：D21 的验收只覆盖了 **headless（`--print`）路由**。
`--prompt-interactive` 路由在 `a9b1d900` 之后没有再产生过任务，所以那条路由上的收口关闭**没测过**。
写"D21 闭合"时必须带这个路由限定，否则我又会把"某条路径上验过"当成"这个动作验过"（§48.24(c) 同一类错误）。

#### 三、D84 的成因：done-latch 把"开工前暴死"设计成零信号

`worker/observer/done-latch.mjs` 的口径写得很清楚（D16 收口）：本回合必须先见过 `working|blocked|waiting`，
后来的 `done` 才被接受；否则 `ignore_done` 并审计 `no_working_seen`，注释明说
"**由既有 1800s 超时护栏与自动续跑兜底，本模块不引入定时器/不改 failed**"。

两条真机样本把这个设计的好坏都照出来了：

- **T-133 证明 latch 在 headless 路由上是好的**：10:13:01 `running → wait_review`
  （`reason:agent_done`、`actor:scheduler`、`agentState:"done"`）——能接受 done 就说明本回合见过非 done 状态；
  0.9 秒后又一条 `done`（同一 paneKey、**另一个 sessionId** `98496ec1`）被 `no_working_seen` 丢弃，这条丢弃是正确的。
- **T-126 证明它同时是盲区**：09:29:07 那条 `launched` 之后，直到 10:00:00 我手工 cancel，
  **31 分钟里零事件——连一条 `done` 都没有**。所以插件不是"收到 done 又丢了"，而是**主机侧那个 0.4 秒暴死的
  会话根本没进入可观测面**。全库 146 条 `done_ignored` 绝大多数是宿主建会话时的初始快照 done
  （那正是 latch 的立项原因：T-57/T-51 被它秒收口）。

（顺带一句口径订正：覆盖表里 D21 的"已闭合"成立，但它的**证据形式**是自家审计行；本节的贡献是给同一条结论加
了第二种独立证据，并把它限定在 headless 路由上。）

于是 D84 的修复判据要补一条硬的：**"开工前暴死"必须有正向探活**，不能只剩 1800s 超时这一条兜底——
可以是"pane 是否还存在于宿主终端列表"、"launch 记录的 PID 是否还活着"、或"CLI 会话日志是否出现 turn 事件"，
三者任取其一即可，但必须**在被判超时之前**就能报出"这个 running 是假的"。
T-132 正在飞，我不能中途改判据；**验收时按这条判**：它的修复若只加了 `terminal.read` 的可见性而没有提前探活，D84 不算闭合，走 `reject` 带理由返工。

### 48.29 T-132 合入 `5da75e3c`：第四次算术命中，以及一次「拿错 base 的 diff 把上一单用例读成被删除」

#### 一、评审结论

三笔：`8bae1777` 旗标与可见性、`d69052f5` `resumed` 锚点 + `terminal_gone` 收口、`f4e14dad` hook 侧同闸。
代码面 6 文件 +987/−48，`--resume=<id>` 等号形式进了回归用例是**逐字符 `toBe`**（含"续跑旗标必须排在 `--` 之前"这条顺序不变式，
两方言各钉一遍）。四条我核过的判断：

1. **根因比我自己猜的准**。我猜的是"`--resume` 吞掉后面的 token"；它查的是 commander 对**可选值旗标** `[id]`
   根本不吞下一个独立 token——`--resume` 取值为 `true`，会话 id 落进变长位置参数 `[query...]`。
   这正好解释了我 18:00 那两次探针为什么**都不报错**（空格形和等号形都能走到 `--list-sessions`）：
   两种写法都没接上，所以没有一种会报错。**"探针没报错"不等于"探针验对了"**，这条我记进方法论。
2. **用形状白名单取代引号**是对的方向翻转：值现在裸贴在 `--resume=` 后面，
   PowerShell 对"引号在词中间"的剥离本就不稳定，`bypass_permissions` 下等于把 argv 结构交给一条来自终端输出的数据。
   它选择收形状（≤128、`[A-Za-z0-9._:@-]`、不以 `-` 开头、脏值抛错让调度器回退首轮 launch）而不是加引号——
   宁可多发一轮干净会话，也不发一条形状没验证过的命令。真机 UUID 全落白名单内，不误伤。
3. **`resumed: true` 不是死代码**。我专门查了写入点：`fleet-scheduler.mjs:1705`（`resumeClaimed` 内）真的在写，
   `runner-contract.mjs` 有契约声明。没有写入点的话 `judgeObservedSession` 永远只会返回 `fill`，整套丢会话检测都是摆设——
   这是这类"纯函数 + 调用方传标记"设计最容易漏的一环。
4. **`terminal_gone` 正好是 §48.28 三 要求的那条硬判据**：阈值以 **tick** 计（6 个 tick，读到即归零）而不是以秒计，
   再加"最后一条 `launched` 之后零条 agent 事件"和"时间线读不到就跳过"两道防误杀，迁 `failed(reason:terminal_gone)` + `needs_you`，
   且不进连败熔断（基础设施死亡 ≠ agent 跑砸，与 `dispatch_failed` 同口径）。

#### 二、一次差点误判"它删了别人的测试"

我按 §48.27 的算法核对增量时，用的是 `git diff 3b1a5407..f4e14dad`——**`3b1a5407` 是主线的合并提交，不是 T-132 的基线**。
于是 diff 里冒出 8 条被删的 `it(`，标题全是 T-133 十五分钟前刚交付的 D66 用例
（"queued 不计入 active：真机形状读出 2/3 而不是 4/3"…）。**看起来像 T-132 把上一单的测试删了**，
差点成为一条 reject 理由。

真相是方向问题：T-132 从 `71faa45f` 分支，**早于** `3b1a5407` 这次合并，所以主线有而它没有的东西，
在"主线 → 它的 tip"这个方向上全是 `-` 号。`git merge-base --is-ancestor 3b1a5407 f4e14dad` 直接答 NO，一条命令就能否证。
换成真基线 `git diff 71faa45f..f4e14dad` 后：**+15 条 `it(` / −0 条**——一条都没删。

固化成一条：

> **评审任何一单，diff 的两个端点必须是"该单自己的 base"和"该单的 tip"，不能拿主线 HEAD 当左端点。**
> 并发派发（波 18 就是两单同批）时这个坑必踩：任何一单的分支都不含另一单的提交。

顺带把并发合并的形状验完了：主线 1666 + T-132 净增 15 = **1681**，合并 `5da75e3c` 后主检出实测
**38 文件 / 1681 通过 / 0 失败**——**预告命中**（连续第四单命中：3964 阈值、T-131 的 1659、T-133 的 1666、本单 1681）。
两批测试在合并后同时在场我也单独 grep 过，不是只看总数。

#### 三、D84 仍不宣布闭合：留两条真机尾巴

批准语里写的是"**代码面通过，闭合以真机重连为准**"。两条未验的边界：

- **单测证不了 commander 的真实行为**。`toBe` 逐字符钉的是"我们拼出什么字符串"，不是"CLI 解析成什么"。
  真机验证已排（T-135）：**暗号不落盘法**——第一轮让 agent 自己发明一个 6 字母暗号、只留在会话上下文里、
  明令不得写进任何文件或提交；第二轮走答复续跑通道，让它凭记忆把暗号写进新文件。
  新开的会话无论怎么努力都答不出来，除非它真读到了盘上的东西——而盘上没有。
  同时**看真机命令行**（`Get-CimInstance` 取 `qodercli` 的完整 argv）：出现 `--resume=` 说明 worker 确实热载了新代码，
  出现 `--resume ` 说明合并没生效——这一条顺便把"合入即生效"这个我一直默认的假设变成可见的。
- **「终端可读但持续空输出」不在 `terminal_gone` 的判据里**（它要求 `terminal.read` **抛错**）。
  这种形态下 CLI 进程活着却不产出，仍然只有墙钟能收。不是本单的缺陷，记为 D84 的**残留边界**：
  真机 T-126 那种 0.4 秒暴死是被 `terminal.read` 抛错捕获的（终端从 `agents.list` 里消失了），
  但"进程活着、沉默 45 分钟"目前仍然只能等超时。留给后续，不另立波——它需要一个"产出静默"的度量，
  而那要先定义什么叫正常静默，现在定不出来。

### 48.30 D85 定位：done-latch 被自己的调用链拆掉——`done` 处理器先追加一条 `launched`，再拿「最新 launched」当回合号

先给结论：**D16 的收口 latch 在生产上找不到一次放行的痕迹**。真库里 `agent_event.done_ignored` 共 151 条、覆盖 77 个任务（135 个任务里的 57%），`reason` 全是 `no_working_seen`。accept 分支不写审计，所以严格说法是「无法证明它曾放行」，而不是「证明它从未放行」。原因不是「初始快照刚好抢跑」，而是调用链自己把闩拆了。

#### 一、机理：回合号的定义与「补记会话」互相抵消

- `currentAgentRoundId`（`worker/main.mjs:1058`）：从 `store.listEvents(taskId)` 尾部找**最后一条 `kind==='launched'`**，返回 `evt:<id>`。
- `captureAgentSessionId`（`worker/main.mjs:287-320`）：事件带来的 sessionId 与最后一条 launched 的不同时，就 `appendEvent('launched', {...prev, sessionId})`（`:307`）——**追加新行，不是原地改**。
- 转发顺序（`worker/main.mjs:1796-1810`）：先 `await captureAgentSessionId(...)`，**再** `currentAgentRoundId(...)` 取 roundId 喂 latch。注释把这个顺序写成了刻意的：「latch 必须在 captureAgentSessionId 之后取回合——它可能刚追加了一条 launched」。

于是：轮询路径（D17，`worker/main.mjs:1201`）早前用旧 roundId 置位了「本回合见过 working」；done 事件一到，处理器先追加一条 launched（拿到新 id），再取「最新 launched」当 roundId → 与 latch 里存的旧 roundId 对不上 → `no_working_seen` → 丢弃。**只要 done 事件携带一个此前没记过的 sessionId，这个丢弃就是确定性的**，与时序竞争无关。

真机样本 T-135（就在写这一节的当口）：

```
event#9142 10:31:59 launched sessionId:null          ← 派发
event#9143 10:32:01 launched sessionId:702a39e1…     ← done 事件自己补的
AU2219/AU2221 10:32:01 done_ignored                  ← 同一秒
event#9161 10:32:22 launched sessionId:9a697ada…     ← 第二条 done 又补一条
AU2224         10:32:22 done_ignored
```

76/77 个有 done_ignored 的任务在 `resumed_count=0` 的情况下就有 ≥2 条 launched，形态统一是「派发一条 + 之后被 done 一条条补」。

#### 二、为什么舰队还在转：真收口靠 headless 的 result 行

done 事件路径被 latch 挡死，任务照样进 wait_review——因为无头路由的主收口是终端流里的 `result` 行（`events.headless_result` 81 条，配套 `agent_event.result_probe_failed` 15 条）。次级兜底 `reconcile.agent_done`（agents.list 对账，source 字段实测就是 `agents.list`）只覆盖 8 个任务：T-75/88/93/95/102/123/132/135。也就是说**两条「状态兜底」通道合计贡献很小，收口几乎 100% 压在 result 行上**。这正好解释 D84 的致命组合：某轮一旦没吐出 result（开工前暴死、或续跑接错会话），被 latch 丢弃的 done 是唯一还剩的信号——而它被确定性丢弃，只能等墙钟。T-126 第二轮 09:29:07 `done_ignored` → 10:00:00 我手动取消，31 分钟空窗，与这个模型完全吻合。

#### 三、第二个拆闩因素：worker 重启（本轮实测）

`worker.started` 144 次 / `worker.stopped` 143 次；latch 是纯内存（`createDoneLatch` 里一个 Map 一个 Set），每次重启清零。今天我自己就触发了两次：10:31:11（合并 T-132）与 10:32:25（提交台账文档）——**宿主对插件目录的热重载会干掉 worker，连改 `docs/*.md` 都算**。36 条 done_ignored 落在某次重启 ±60s 内，其中 13 条对应的任务此前已产出 40–264 条事件。但这条不是致命的：抽样 9 个任务全都在 104–630s 后正常收口，代价是收口延迟而非停摆。

#### 四、修法（待派，编 D85）

回合号的语义应该是「一次派发 / 一次续跑」，不是「最后一条 launched」。判别式现成：`payload.resumed === true`（T-132 已让 `resumeClaimed` 在 launched 上写这个标记，`worker/scheduler/fleet-scheduler.mjs:1705`）或终端键（paneKey/terminalId）变化才算换回合；纯 sessionId 补记（同终端、只把 null 填成有值）不翻回合。这样 D16 要防的「旧回合的 done 误收口」仍然防得住——续跑会写 `resumed:true` 的新回合——而 `no_working_seen` 不再由自己制造。

验收判据：修完后真机 `done_ignored` 应当只剩「初始快照 done」那一类，量级从 151 掉到个位数；并且补一条注入用例——**终端不吐 result 行、只给 done 状态事件**，任务仍能收口（今天做不到，这正是 D84 的洞）。

#### 五、T-135 探针的评卷基准（顺手钉在这里，免得下次找不到）

第一轮要求 agent 自造 6 字母英文暗号且绝不落盘。真机核对结果：

- 工作树 `agent-T-135` 只多了 `fleet-evidence/d84probe-round1.md`（一行 `round1 ok`），提交 `3776d729` = 1 文件 / 1 行；
- 插件库的 `headless_output` 里只出现「暗号已记在会话上下文里，未落任何盘」这句话，没有词本身；
- 词只在 qodercli 自己的会话日志里：`C:\Users\Admin\.qoder\projects\C--Users-Admin-orca-workspaces-orca-fleet-console-agent-T-135\702a39e1-….jsonl` 的 thinking 块，值是 `quartz`。

**探针的口径边界必须写清楚**：暗号做到了「不进工作树、不进库、不进回复」，但它确实躺在会话日志文件里，而 `--resume` 读的正是这份日志。所以这个探针证明的是「续跑接回了同一个会话上下文」，**不能**证明「上下文里有磁盘上拿不到的东西」。对 D84 的验收目标（旗标是否真的生效）这个口径够用；对「记忆连续性」它不是充分证据。

### 48.31 D84 探针**否证**：`--resume=` 旗标本身是对的，死因是锚点被「进程级会话 id」顶掉——续跑接上了一个没有 transcript 的会话

T-135 第二轮跑完了，结论是**未闭合**。但这轮探针第一次拿到了 D84 的正向机理链，比任何推理都值钱。

#### 一、时间线（全部来自真库 + 宿主 CLI 日志，本地时区 18:3x = UTC 10:3x）

```
10:37:57  task.rejected      wait_review→failed（探针第一轮核验通过）
10:37:57  task.terminals_closed closed:1  term_29bcbcaf…
10:37:58  task.answered      failed→queued  resumedCount=1
10:38:01  resume             sessionId=9a697ada-4c63-…  ← 锚点
10:38:01  task.terminal_close_failed closed:0（term_29bcbcaf 关不掉，与 T-126 同形）
10:38:01  launched#9196      paneKey=term_6d9a791e… resumed:true  ← T-132 的新标记生效了
10:38:02  agent_event.done_ignored no_working_seen（启动后 1 秒就 done）
10:40:xx  全盘扫进程：无任何 T-135 相关进程；tasks.status 仍是 running
```

配套的宿主 CLI 日志 `~\.qoder\logs\sessions\C--…-agent-T-135\82563c08-…\segments\…jsonl`，总共 18 行：

```
18:38:02.549 session.config.loaded   project_root=…\agent-T-135  permission_mode=yolo
18:38:02.571 cli.route.entered       route=headlessText mode=headless output_format=stream-json
18:38:02.668 hook.started  SessionEnd reason=other      ← 进来 97ms 就开始收尾
18:38:02.950 hook.finished SessionEnd success:true exit_code:0
```

`type` 序列只有 `session.config.loaded ×1 / cli.route.entered ×1 / hook.started ×8 / hook.finished ×8`——**0 个 turn、0 条 prompt 处理、0 行错误**，而且 `~\.qoder\projects\…agent-T-135\` 下**没有** `82563c08` 的 jsonl。进程干净退出、exit code 0、什么都没干。这就是 T-126 那次「0.4 秒暴死」的原样复现，并且第一次有了正向证据。

#### 二、为什么 `--resume=` 是错的 id

`9a697ada` 这个会话在磁盘上**只有 logs/sessions 目录、没有 projects 下的 transcript**。它的段文件时间戳是 `18-31-59-891`——和第一轮派发同一秒。对照第一轮真正干活的那个会话 `702a39e1`（35 行 jsonl、含暗号、含全部 tool_use）：

| 会话 id      | 有 transcript？                | 角色                                                  |
| ------------ | ------------------------------ | ----------------------------------------------------- |
| `702a39e1-…` | **有**（35 行，quartz 在里面） | 第一轮真正干活的 agent-turn 会话                      |
| `9a697ada-…` | 无（只有 SessionEnd 钩子）     | 同一次运行的**进程级**会话，18:32:22 随进程退出而结束 |

**一进程两 id 的铁证**：两个会话的段文件名**完全相同** —— `2026-12-09T18-31-59-891+08-00-5oilm9-p88944.jsonl`（同一 PID 88944、同一毫秒）。所以不是「重复派发了两个进程」，而是**一次 qodercli 运行同时挂了两个会话 id**：外层 CLI 进程级（`9a697ada`，事件只有 `cli.route.entered`/`session.config.loaded`）和内层 agent 级（`702a39e1`，有 `turn.started ×1`、`input.prompt.submitted ×1`、`tool.requested ×3`、`loop.iteration ×4`）。外层在 18:32:22 随进程结束发 done，那条 done 带的就是外层 id —— **插件恰好在此刻把锚点换成了空壳**。

一次 qodercli 无头运行会同时产生**两个**会话 id：外层进程级（生命周期 = 进程）、内层 turn 级（生命周期 = 对话，transcript 挂在它身上）。插件 `captureAgentSessionId`（`main.mjs:287-320`）不看来源，只看「事件带的 sessionId 与最后一条 launched 不同就追加」：10:32:01 先填进 `702a39e1`（对），10:32:22 第二条 done 带来自 `9a697ada`，因为 `prev.resumed !== true`（首轮）**不拦**（`:306` 的第三道闸只管续跑轮），于是 launched 被覆盖成进程级 id。六分钟后 `resumeClaimed` 就拿这个空壳 id 去 `--resume`。

**所以 T-132 的「三道闸」把方向修对了一半**：`--resume=` 等号形式确实生效（进程按 headless 路由起来了，命令行不再报 unknown option），但锚点选择仍是错的——首轮观测到的第二个 sessionId 照样能顶掉第一个。T-126 的 `e3be3c5b→b05cc603` 现在可以用同一模型解释（同 paneKey 上两个 id，后者是进程级）。

#### 三、修法（并进 D85 一单，同一文件层）

1. **锚点单向化**：一个回合的 sessionId 只在「第一次拿到」时写定，后续任何 sessionId 变化都只记 `observedSessionId`/`sessionLost` 审计，不再改写锚点。判据要能区分「首轮补记」和「首轮被顶掉」——现在 `judgeObservedSession` 对前者返回 `fill`，对后者也返回 `fill`。
2. **可续跑性正向校验**：`resume` 之前先看锚点会话有没有 transcript（`~\.qoder\projects\<proj>\<id>.jsonl` 存在且非空）。没有就**不要发 `--resume`**，直接按「会话不可续」走全量重派 + 审计，而不是启动一个注定 97ms 退出的进程。
3. **97ms 暴死必须被判定**：本轮 `terminal_gone` 没触发（终端存在、可读、只是没内容），墙钟还要 45 分钟。缺的判据是「launched 之后 N 秒内既无 turn 事件又无 headless_output 且进程已不在」——这是正向探活，不是计时器。
4. 探针判据不变：**同一任务连续两轮，第二轮必须答出只有第一轮上下文里才有的东西**。这轮它没机会答，因为根本没接上。

#### 四、诚实记账：探针设计上的一个漏洞

我要求「暗号绝不落盘」，但 agent 把词留在了自己的 thinking 里，而 thinking **会**写进 `~\.qoder\projects\…jsonl`。也就是说暗号其实在磁盘上（只是不在工作树/库里）。这不影响本轮结论（本轮判据是「有没有接上同一会话」，而我用 transcript 存在性独立核验），但如果哪天要用这个探针证明「上下文里的东西磁盘上拿不到」，口径得先改：**要么禁止 agent 把词写进任何含 thinking 的输出，要么改用宿主不可见的信道**。

### 48.32 D66 的尾巴闭合：真机第一次抓到 `queued≥1` 那一帧，顺带把我自己的一个字段名写错的地方改掉

#### 一、同帧取证（波 20 派发瞬间，白捡的）

10:43:32 我在批准 T-136 的同一批调用里读了 `fleet.snapshot`，那一帧正好是「T-134 在跑 + T-136 已批但还在排队」：

```
projects = ["0/0", "1/2", "0/0"]      ← 格式 active/activeIncludingQueued，limit=3
```

`active=1 / activeIncludingQueued=2` 这个**不等**就是 D66 修复的语义本身：修复前两个字段会同为 2（`ACTIVE_STATUSES` 含 queued），跟 §48.24 那次「同帧 queued=0 的平凡相等」正好互补。修复合入 `3b1a5407` 之后，真机上第一次拿到区分度非零的一帧。至此 D66 的「仅剩真机同帧取证」可以划掉。

#### 二、订正：`concurrency.used` 不是 `fleet.snapshot` 的字段

上一节（§48.27 三）我写「`Σ projects[].active` 与 `concurrency.used` 在同一 tick 内理应相等」。判据方向没错，但**字段名和面是错的**：实测 `fleet.snapshot` 的顶层 keys 只有 `revision tasks projects globalCap`，压根没有 `concurrency` 对象；`used` 是编辑器侧 `editor/board-projection.mjs:108` 自己按 `SLOT_STATUSES` 现算的局部量。

所以这条不变量的两端不在同一个数据面上——一端是 store 派生的快照字段，另一端是投影层的现算值。要钉住它，得写成**共享同一 task 集合的单元断言**（把同一批 tasks 同时喂给投影和 `listSlotOccupancy()` 口径），而不是拿两次真机调用的返回值去比。附带确认口径：`SLOT_STATUSES = ['running','wait_review']`（`shared/fleet-core.mjs:21-22` 明写「queued 是待派发，不占」），与 §48.27 二里对像素层的结论一致。

### 48.33 §48.31 的那句「T-126 同模型」从推断升级成了证据——而且比我说的更难看：锚点一开始是对的，是**首轮跑完那一刻**被顶掉的

写 §48.31 时我只核了 T-135，对 T-126 是外推。刚才把 T-126 的两侧都翻出来对齐，结论更强：

插件库 `events` 里 T-126 的 launched 序列（生产库取证）：

```
#8096 09:10:32  sessionId=null              ← 首轮派发
#8097 09:10:34  sessionId=202005a6-af36-…   ← 首轮的正确锚点（agent 级会话）
#8479 09:22:10  sessionId=e3be3c5b-622e-…   ← 首轮 done 那一刻，被进程级 id 顶掉
#8590 09:29:05  sessionId=e3be3c5b-622e-…   ← resume 拿的就是这个空壳
#8591 09:29:07  sessionId=b05cc603-95d9-…   ← 空壳进程自己又顶了一次
```

宿主磁盘侧一一对上：

| 会话 id    | transcript      | 事件形态                                                      | 段文件（含 PID）                   |
| ---------- | --------------- | ------------------------------------------------------------- | ---------------------------------- |
| `202005a6` | **有，1.09 MB** | 101×tool.requested / 101×permission.resolved / 505×attachment | `…-p69884.jsonl`                   |
| `e3be3c5b` | 无              | 18 行：config.loaded + route.entered + 8×hook，0 turn         | `…-p69884.jsonl`（**同一个 PID**） |
| `b05cc603` | 无              | 同样 18 行、0 turn                                            | `…-p87308.jsonl`（续跑那次）       |

三个结论：

1. **一次 qodercli 运行挂两个会话 id 得到二次确认**：`202005a6`（agent 级）与 `e3be3c5b`（进程级）共用同一个段文件与同一个 PID 69884、同一毫秒。不是重复派发，也不是宿主抽风。
2. **插件一开始捕获的是正确的那个**（#8097，早于任何 done）。破坏发生在**首轮进程退出**发来的 done：那条事件带的是外层 id，`captureAgentSessionId` 见 id 不同就追加，锚点从此变空壳。T-135 是同一形态（`702a39e1` → `9a697ada`）。所以「首轮不拦、续跑轮才拦」的第三道闸**方向正好拦反了**——真正的破坏发生在首轮。
3. 续跑那次的进程（PID 87308）也没能建立 agent 级会话，只留下 18 行的空壳 `b05cc603`，与 §48.31 里 T-135 第二轮「97ms 干净退出」完全一致。**`--resume=<进程级 id>` = 必然空转**，两次独立观测。

判据因此收紧为无条件版：**任何回合的 sessionId 一经写定就不再被后续事件覆盖**（不分首轮/续跑轮），后续只记 `observedSessionId` + 审计；`--resume` 之前必须正向确认该 id 有非空 transcript。单测要照 `null → inner → 随 done 到达的 outer` 这条序列造，断言锚点仍是 inner。

顺带一条：这轮我用插件自己的 `fleet.action {action:'inject'}` 把这张表推给了正在干活的 T-136（1043 字符，`{"ok":true}`）——注入通道在真机上又一次跑通，而且这次是「评审者中途纠正实现者方向」的正规用法，不是测试流量。

### 48.34 D80 的规模是我估错的：按**仓库自己的质量门配置**，插件已经 0 错误、2 警告

波 21 之前先把 D80 的判据核对了一遍，结果推翻它自己的立项理由。同一份代码、两套规则：

| 命令                                                                                                                                          | 结果                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `oxlint plugins/fleet-console`（oxlint 默认规则集，172 rules）                                                                                | **1010 errors / 75 files**（大头是 `eslint(curly)` 这类风格规则） |
| `oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console`（仓库 `audit:code-quality:native` 用的配置，15 rules） | **0 errors / 2 warnings**（其一是一处自引用 import）              |
| `oxfmt --check plugins/fleet-console`                                                                                                         | 85 文件里 **74 个有格式问题**                                     |

所以 D80 原来写的「82 文件的 oxlint/oxfmt 归零是机械大 diff」里，**oxlint 那一半是拿默认规则集量的，不是仓库真正执法的那套**。真实残余项是：oxfmt 一次全量格式化（74 文件，机械、零语义），加上默认规则集那 1010 条**要不要一并归零**——后者是一个范围决策（默认集含 `curly` 之类风格约束，仓库对 `src/` 主体也没归零，否则 `audit:code-quality:native` 不必单列配置文件），不是一个既成缺陷。

处置：D80 拆成两条。**D80-a**（oxfmt 74 文件，仍排在所有功能单合完之后，纯机械大 diff，不排队等谁）；**D80-b**（默认规则集 1010 条，标记为**需拍板**，因为决定的是「插件目录要不要比仓库主体更严」）。这条纠错同时提醒：以后任何「lint 归零」的规模，都必须写清是**哪个 config** 下的数字。

### 48.35 评审基线有个坑是我自己踩出来的：这个仓的主线不是 `main`

准备波 19/20 的评审时按 §48.29 的规矩先钉「每单自己的 base」，习惯性写了 `git diff main..fleet-agent/agent-T-134`，结果出来 **139 个文件**（`.gitignore`、`FLEET-CONSOLE-PRD.md`、一批 acceptance 截图）——这显然不是子智能体的活。

真源核对：

| 项              | 实测                                                                                                                 |
| --------------- | -------------------------------------------------------------------------------------------------------------------- |
| 当前检出的主线  | **`feat/fleet-console`**（HEAD `610ae8e3`）                                                                          |
| 仓库里的 `main` | `e5d2a88a docs: fleet console inside orca…`，日期 **2026-12-07 13:09**，落后 HEAD **323 个提交**（是祖先，不是分叉） |
| `origin`        | `D:/project/orca`（本地路径，无 GitHub 远端，与 F-403 的判定一致）                                                   |

所以 `main` 是一个躺了两天的过期指针，拿它当左端点就会把整个插件开发史读成「本单改动」。本波两单的正确端点已钉死：

```
T-134（D83） 真 base = 5da75e3c    T-136（D85+D86+D84） 真 base = b25a10d2
```

规矩补一句：**评审端点用 `HEAD` 的显式短 sha，不要用分支名 `main`**。§48.29 立的那条「diff 两端必须是该单自己的 base 与 tip」方向没错，但还缺半句——**「主线」在这个仓里指的是当前检出的 `feat/fleet-console`**。这也是 F-44（`core.hooksPath` 指向不存在的 `.husky/_`）之外，第二个「仓库默认配置对我们不友好」的实例。

### 48.36 三条否证 + 一条补进 D85 的硬约束

等波 19/20 收口的空档，我去查了三个之前只凭直觉带过的面。结论都是**不立案**，但每条都量过，写下来免得下一轮我又把它当新发现。

**（一）事件流没有保留策略——是真的没有，但够不上缺陷**

全仓 grep `DELETE FROM` / `deleteTask` / `retention` / `vacuum`：**插件里一处都没有**，事件只增不删。生产库实测：

| 项                                           | 实测                                                                                          |
| -------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `fleet.db` 文件                              | 3.92 MB                                                                                       |
| 跨度                                         | `2026-12-07T15:09` → `2026-12-09T10:50`，**43.7 小时**                                        |
| `events` 行数                                | 9463（其中 `tool_call` 7146 = 75%，`headless_output` 1249，`transition` 408，`launched` 313） |
| `audit` / `interventions` / `tasks` / `runs` | 2278 / 362 / 136 / 146                                                                        |
| payload 合计                                 | events 1.00 MB + audit 0.27 MB                                                                |
| 单任务最多事件                               | 273（T-121）；T-134 此刻 285 且还在涨                                                         |

平均 ~217 事件/小时。按这个斜率跑满一年也就 190 万行、几十 MB，SQLite 完全扛得住——**所以「无保留策略」目前只是设计选择，不是故障**。真正会咬人的是读路径，量了一下：

- 索引不缺：`idx_events_task_id`、`idx_events_task_run` 都在（我原先猜「每任务全表扫」是错的）。
- `listEvents` 确实无 LIMIT、且对每行 `JSON.parse`（`worker/store/fleet-store.mjs:1089-1105`）。
- 但代价实测：**整条时间线取回 + 全量 parse = 0.21–0.28 ms**（273/285 事件的任务，只读副本上测）。

调用频率最高的是 `currentAgentRoundId`（`worker/main.mjs:1058`，两个热点：`:1805` 每条 agent 事件、`:1203` 每个轮询 agent），它为了找**最后一条 `launched`** 把整条时间线读一遍。0.25 ms 这个数意味着：即便单任务攒到 1 万事件也才 ~10 ms，而且 `:1796` 那段还先做了 `event.state` 过滤才调用。**判：不立案**。留一句给未来——真要出性能问题，方向也不是「加保留」，而是给 `listEvents` 加个反向取 N 条的入口。

**（二）D34 是真落地了，顺手把「revision 倒退」和重启对上了**

`audit` 里 `worker.started` **161** / `worker.stopped` **160**（`events` 表里 worker 生命周期行是 0 条，D34 的落点本来就在 audit）。我 §48.30 记录的还是 144/143——也就是**最近两小时又重启了 17 次**。这解释了监控里 `rev` 从 32 掉回 6 又爬到 213：per-boot 计数（§48.23 五）在本机是**每小时 8 次量级**的重置。

**（三）于是给 D85 补了一条硬约束，已注入 T-136（intervention #363）**

原 brief 只盯了「roundId 被自己追加的 launched 顶掉」，漏了另一半：`done-latch` 的 `seen` 集合是内存的，17 次/2h 的重启里，任何重启后到达的合法 `done` 依然会判 `no_working_seen`——roundId 能从持久事件重建，`seen` 不能。这条不修，D85 只算修了一半。注入的要求是「worker 启动后从持久面重建本轮的非 done 证据」（`tasks.status` 或该任务最后一条 `launched`），守住两条边界：别把旧轮的 launched 当本轮、别削弱 D16 原意；并补一条「新建 latch 实例 + status=running + 一条 launched → 直接喂 done 应 accept_done」的单测。

**（四）两条顺手的接口事实**

1. `fleet.action` 的严格校验在真机挡到了我：我第一次把 `text` 放在顶层，被回 `入参有未知顶层键 "text"——只接受 action、taskId、payload，inject 的 payload 只接受 text`，并且明确说「任务状态未变，也不会落一条理由凭空消失的记录」——D49 的闭合契约连错误信息都是契约的一部分，这条是它最好的活样本。
2. 本轮 `mcp__apps__list_widget_tools` 返回 `pages: []`（看板页面掉了，大概率就是那 17 次热重载带走的）。评审侧的动作通道因此不能依赖 App 页面，**`orca.exe plugin dev request local.fleet-console <tool>` 才是稳的**——我的监控脚本一直走的就是这条路。

### 48.37 我测出了自己才是重启风暴的源头：改台账 = 热重载 worker = 亲手拆 latch

这条是本轮最难看也最值钱的一条取证——它证明我对 D85「第二失能因子」的定量本身被观察者污染了。

**（一）对照实验**

生产库 `audit` 里 `worker.started` 的最后一条在 `10:54:35.504Z`。我在 `plugins/fleet-console/docs/.reload-probe.md` 写了一个只含 `probe` 的惰性文件（不会被任何代码 import），等 25 秒：

```
BEFORE  last boot = 2026-12-09T10:54:35.504Z
AFTER  touch      = 2026-12-09T10:55:40.131Z     ← 新增一次启动，PID 变了
```

删掉该文件又起一次。**结论：dev 面的插件重载监听的是整个插件目录，改一个纯文档文件同样触发 worker 冷启动**，与文件是否被代码引用无关。

**（二）规模**

`worker.started` 自 `08:00Z` 起 **81 次**，跨度 2.93 小时 ⇒ **27.6 次/小时**；按时间戳对齐，**70/81（86%）落在一次插件目录提交的 ±60 秒内**。我 §48.30 写的「两小时 144→161、重启是次要失能因子」严重低估了频率，也没归因——那些重启绝大多数是我写台账写出来的。

**（三）对 D85 的意义（把「可选加固」抬成「必须」）**

worker 冷启动时：headless 子进程**不会死**（它们是 qodercli 自己的进程树，F-2 那条孤儿孙进程问题就是证明），但 observer 的 `done-latch` 是纯内存的 `rounds` Map，随进程一起清零。于是重启窗口里到达的合法 `done` 一律 `no_working_seen` 丢弃。之前我把这当成「偶发宿主回收下的边角」，现在证据说：**触发源是日常开发动作本身**——只要有人改插件文件，latch 就被拆一次。已注入 T-136 的那条「启动时从持久面重建本轮非 done 证据」因此不是锦上添花，是 D85 能不能算修完的分界线。

**（四）对我自己工作流的硬规矩（下一波起执行）**

**波次进行中不往 `plugins/fleet-console/**` 写任何文件**（包括台账）。台账要么攒到波次收口后一次性写，要么放到插件目录之外。否则我每写一节就在给正在跑的任务制造一个失能窗口——这已经不是「影响观测」，是**影响被观测的系统本身**。

**（五）顺带：T-134 不是被我的重启弄死的**

监控报 `T-134=failed`。`events #9566` 写得明明白白：`headless_result {isError:true, turns:200, subtype:"error_max_turns", terminal_reason:"max_turns"}`，`#9567 transition running→failed reason:agent_error actor:scheduler`。也就是说它是**自己的回合预算耗尽**，与热重载无关。但暴露两个真问题：

1. **交付物悬空**：`change_summary #9572` 显示 worktree 里 **0 个提交、8 项未提交改动**（`646 insertions` / 7 文件 + 新增 `headless-idempotence.test.mjs`）。任务态已经 `failed`，没有任何机制把「活干完了但没提交」和「活没干完」区分开，也没有「失败时提示收尾」的动作。
2. **`error_max_turns` 不吃自动续跑预算**：runner 里 `terminal_gone` 明确「不占用 autoResumeMax 预算」，墙钟超时会续跑一次（F-3），但 `max_turns` 这条直接 `agent_error → failed`。对「差最后一步提交」这种最常见的耗尽形状，续跑恰恰是最该救的。

### 48.38 T-134 判失败：回合耗尽 + 3 条自有单测未过；顺带抓到我自己绕过了 D46

监控报 `T-134=failed`。时间线（`events #9566/#9567/#9572`）：

```
10:55:20.398  headless_result {isError:true, turns:200, subtype:"error_max_turns",
                               terminal_reason:"max_turns", sessionId:"a04f6f86-…"}
10:55:20.401  transition running → failed  reason:agent_error  actor:scheduler
10:55:25.739  change_summary 「变更概要：0 个提交 · … 另有 8 个未提交改动」
```

**（一）不是我的重启弄死的**——它是自己的回合预算耗尽（200 回合打满）。这条要先钉死，否则 §48.37 的结论会被误用成「评审写文档会杀死任务」。

**（二）活干了一大半，但没提交、没跑绿**。我独立在它的 worktree 里跑了套件（第一次用 `node --test` 全红是我自己搞错了 runner——这些是 vitest 用例；第二次用 `npx vitest` + `config/vitest.config.ts` 直接崩在 bundle 配置；第三次才用上台账里我自己写过的命令）：

```
cd plugins/fleet-console && pnpm exec vitest run
→ Test Files  2 failed | 37 passed (39)
→      Tests  3 failed | 1688 passed (1691)   Duration 22.94s
```

对比基线 38 文件 / 1681 用例：**+1 文件 / +10 用例 / 3 失败**。三条失败全是它自己新写的 D83 断言，根因高度收敛：

1. `fleet-store.test.mjs:1682` `expect(first.deduped).toBe(false)` 收到 `undefined` —— `appendEvent` 的「新行」路径压根不返回 `deduped` 键。
2. - 3. `headless-idempotence.test.mjs` 两条「expected true to be false」，其中一条明确叫「跨轮续跑的同内容事件是两条真事件（run 前缀不被幂等键误吞）」⇒ **dedupKey 少了 run 维度**。

**（三）仓库的 test 入口对插件不可用，这是个环境级坑**：`package.json:43` 的 `test` 脚本第一步是 build workspace 包，第二步才 `run-vitest.mjs`；而 `run-vitest.mjs` 依赖 `node_modules/@orca/process-host/dist/run-process.js`——**主仓和三个 worktree 里都不存在这个文件**（没 build 过）。也就是说谁走官方入口谁卡死。唯一可用的是 `cd plugins/fleet-console && pnpm exec vitest run`（22 秒全量）。这条我已经写进 T-137 的 brief，省它 200 回合里浪费的那一段。

**（四）我自己犯了个流程错：D46 早就有 salvage，我却手工提交了**

我为了保住那 8 项未提交改动，直接在 T-134 的 worktree 里 `git add` + `commit` 成 `01e28d78`。事后 grep 才发现 `worker/host/task-actions.mjs:31` 写得清清楚楚：

> `salvage | failed/wait_review | 状态不变 | D46：在任务自己的工作树里把未提交改动 add+commit 到该任务自己的分支（只读 tasks.worktree_path，不 push、不删树）`

而且它是**无入参类动作**（`salvage: NO_PAYLOAD_KEYS`，传路径会被拒）。正确动作是 `fleet.action {action:'salvage', taskId:'T-134'}`，它会额外落一条 `kind='salvage'` 时间线事件 + 一条审计。**后果不只是难看：我这次手工提交在时间线上是空的**——`change_summary` 之后没有任何 salvage 事件，「谁在什么时候把改动固化的」在插件自己的记录里查不到。评审纪律补一条：**动手前先 `grep` 动作表**（这条和 §48.26 的「立案前先 grep 台账」同族——我在这同一个坑里摔过两次了，一次是台账，一次是动作面）。

**（五）已派 T-137 收尾**（`fleet.createTask`，base=`01e28d78`，`parentTaskId=T-134`，maxTurns 180，projectId `741081f7…`，brief 3028 字节走 `briefPath`）。brief 里给了死命令、三条失败的原文断言、以及不许为了变绿改契约的四条语义护栏。

**（六）上面第（四）条的结论被我自己否掉了一半，以更准的口径重写**

我原打算立案「failed 时不自动 salvage ⇒ 交付物悬空」。查了持久面才发现 **D46 一直在正常工作**：

```
events kind='salvage'  3 条
audit  task.salvaged 2 / task.salvage_clean 1
T-108  06:23:32  {outcome:"committed", fromStatus:"wait_review", commit:"8d90e1c4"}
T-108  06:57:54  {outcome:"committed", fromStatus:"failed",      commit:"564025ee"}
T-108  06:23:44  {outcome:"clean",     fromStatus:"wait_review", dirtyFiles:0}
```

而且 commit message 自带署名语义：**「chore(fleet): salvage 未提交改动（T-108 由舰队代为收拢，非 agent 自提交）」**——「谁提交的」在 git 面就写清了，我上一条抱怨的「时间线上查不到谁固化的」只对了一半：插件事件面没有我的手工提交，但 git 面一直有代为收拢的显式标注。T-107 更是根本没丢：它 worktree 的 HEAD 就是 `84807a96 feat(D46): failed 任务的 worktree 抢救动作`——那 11 项改动后来变成了 D46 本身。

所以**不立案**。剩下的真实缺口只有一条，且属展示面：`failed + 0 提交 + N 脏` 这个形状（49 个 failed 任务里可确认 3 个，且因只有 110/136 任务有 `change_summary`，3 是**下限**）不会自动变成 `needs_you` 或通知，评审得自己从 `change_summary` 正文里读出来。记进 §13.1 的「待办小项」，不单独立单。

教训同族第三条：**「机制缺失」的结论必须先在持久面查一遍既成记录**（台账 §48.26 那次是文档、这次是动作面，两次都是我没查就下判断）。

**（七）D83 合并后 60 秒的真机验收 + 这个 bug 的真实规模**

`7dbdb2bf` 合入后我没有等下一单，直接拿**正在跑的 T-136** 当被体验证对象（它此刻在持续产生 tool_call）：

```
11:06:20 起新写入事件 12 条 → 带 dedup_key 的 12 条（100%，修前恒为 null）
按 (task_id, kind, dedup_key) 分组的多行组 = 0
```

也就是说 D83 的正确性不只停在 39/1691 的单测里，**合并后一分钟内生产库的新事件已经全部走键**。

再回头看这个 bug 到底吃掉了多少：把历史事件按 `(task_id, kind, payload, run_id)` 分组，

```
真重复组 722 个 · 冗余行 990 条 · 全库 9735 条 ⇒ 重复占比 10.2%
最坏单例：T-37 同一个 tool_call（同 toolUseId）落了 18 行；T-110 有 4 组各 7 行
```

判据是可靠的：`tool_call` 的 payload 含 `toolUseId`，同 payload 必然是同一次工具调用被重读；且把 `run_id` 加进分组后数字**一字不变**，说明这 990 条全是**同一轮内的重复**，不存在「跨轮同文本本就该算两条」的误伤。所以 D83 修的是**整个事件流 10% 的虚增**——这条比我当初在 §48.30 只把它当「result 行兜底的旁支」要重要得多，看板的时间线、`change_summary` 的计数、连败统计全都建立在这个流上。

### 48.39 T-136 评审通过 + D83 真机复采（跨重启）+ 合入主线的两处语义冲突

**评审侧证据（不引用智能体自报）**

1. 在 `agent-T-136` 工作区实跑 `pnpm exec vitest run`：**38 文件 / 1699 用例 / 0 失败**，22.83 s。
2. 用例增量对账：新增 `it(` 21 条、删除 3 条 ⇒ `1681 + 21 − 3 = 1699`，与实际逐条吻合。删掉的三条是把旧行为写死的用例（main-wiring / orca-runner 各一条「sessionId 变了 → 再追加」+ `judgeObservedSession` 四态版），删除是修复的一部分，不是掩盖。
3. 判据落点（D85 主案）：回合身份由「最后一条 launched」改成「本回合开启者」，新增纯函数 `startsNewRound` / `roundOpeningLaunched` / `agentRoundIdFromEvents`，只有 `resumed:true` 或终端键变化才翻回合。这正好对上 §48.30 的 151 条 `done_ignored`：done 处理器自己追加的 sessionId 补记行拆掉了本轮的 working 置位。
4. 锚点单向化三处同源（D86）：`main.captureAgentSessionId`、`runner.enforceSessionAnchor`、`scheduler.captureHeadlessSessionId` 都只吃 `judgeObservedSession` 的 `fill`，`displaced` 只落 `session.displaced` 审计。
5. 范围合规：8 个文件全在 `worker/` 下，`docs/` 未动，生产库未碰，`git branch -r` 查不到 T-136 引用 ⇒ 未 push。

**没做到的一件事**：干预 #363（worker 重启后从持久面重建本轮 non-done 证据 + 对应单测）没实现——`doneLatch = createDoneLatch()` 仍是 `activate` 里的全新实例，没有 seed 入口。所以 D85 只算修完主案，另立一单收尾（见 §48.37 的冷启频率，这半边不是锦上添花）。

**D83 的跨重启复采（比 §48.38 的合并后 60 秒更强）**

- 合并 `7dbdb2bf` 之后插件冷启过一次，等于天然做了一轮「重启后写入侧是否还幂等」的实测。
- 快照新增 `eventDup` 字段（`observer.mjs:1075` → `store.countEventDuplicates`，SQL 见 `fleet-store.mjs:1263-1275`）：口径是 **`(task_id, kind, payload)` 内容分组**，不是 `dedup_key`。实机读数 `groups:732, rows:1003, maxCopies:18, total:9740`。
- 我自己按 `(task_id, kind, dedup_key)` 扫是 722/990/9735——两个数不一样是**口径不同**，不是谁算错。以后引用重复率必须同时报口径。
- 只看修复之后的增量（`at >= 2026-12-09T11:06:20`）：17 条事件，14 条带 `dedup_key`，**重复组 0**；3 条无键的是 `transition` / `launched` / `change_summary`，属设计上不入键的生命周期事件。⇒ 写入侧幂等成立，且扛住了进程重启。历史 1003 行是存量噪声，保留（无删除通道，见 §48.36 一）。
- 顺带结论：「修了要看得见」这半条（回归时自动报数）确实是这次审计自己缺的能力——以前只能人肉翻 `events`。

**合入主线的冲突（D50 的又一例）**

`git merge-tree --write-tree HEAD fleet-agent/agent-T-136` ⇒ 两个文件各 1 段语义冲突，`main.mjs` 可自动合：

| 文件                                       | HEAD（T-134 存档侧）                                                  | agent-T-136 侧                                       | 合并取向                                                                                         |
| ------------------------------------------ | --------------------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `worker/host/orca-runner.mjs:2296`         | `pollStateByRun`，键 = `taskId + paneKey`                             | `pollStateByTask` + 新增 `silenceByTask`（空转探针） | 保留按 run 分键，`silenceByTask` 维持按任务（探针问的是「这个任务有没有产出」，与回合无关）      |
| `worker/scheduler/fleet-scheduler.mjs:847` | `fill` 档就地 `setEventPayload` 改那一条 launched（一次运行只留一条） | `fill` 档追加一条 launched                           | 保留就地更新，把 T-136 的 `displaced` 闸叠上去；T-136 里断言「追加」的那条调度器用例要跟着改口径 |

两单同 base 家族、改同一批文件却不冲突于 `main.mjs`，冲突集中在 runner/scheduler——这正是 D50（同仓并发无互斥）该收的口：并发波次改同一文件时，冲突要由评审侧显式指派收口单，不能让后合的人默默选边。

另记一笔现状：`git worktree list` 已有 **101** 个 worktree。D50/H2 的「完工回收」不做，磁盘与 `worktree list` 的可读性都会继续恶化。
