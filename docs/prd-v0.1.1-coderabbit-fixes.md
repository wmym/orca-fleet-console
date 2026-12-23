# Fleet Console v0.1.1 — CodeRabbit 评审意见修复 PRD

- 目标仓库：`wmym/orca-fleet-console`（独立发布仓，`D:\project\orca-fleet-console-standalone`）
- 基线：`v0.1.0` / `4aa8a382506c4ca6dd5c22a57c469844bef5b575`
- 来源：上游 PR #77585 CodeRabbit 评审（53 条），逐条核实后全部采纳（1 条已在上游分支修复口径中重述）
- 发布目标：`v0.1.1`（代码修复 + 社区上架作战地图图片）
- 约束：
  - 不改变任何对外请求/响应字段语义以外的契约；不削弱既有测试，不放宽断言来"变绿"。
  - 每条修复必须有回归测试；跨平台测试优先在 Windows Node 24 下可跑。
  - 所有代码改动提交到各任务当前分支，不改简报与 PRD。
  - 安全相关修复（提示词文件 symlink、PR 凭据、settings 通道）不得引入新凭据落盘或回显。

## 分组与派发

| 组 | 范围 | 对应章节 |
|---|---|---|
| G1 | `worker/github/pr.mjs`、`README.md`、`editor/protocol.d.ts` | §1 |
| G2 | `worker/surface/commands.mjs`、`worker/surface/status-bar.mjs`、`worker/host/git-diff.mjs`、`worker/host/git-diffstat.mjs` | §2 |
| G3 | `worker/host/worktree-deps.mjs`、`worker/surface/recycle.mjs` | §3 |
| G4 | `worker/handlers/draft-task.mjs`、`worker/host/pr-map.mjs` | §4 |
| G5 | `worker/host/orca-runner.mjs`、`worker/host/usage.mjs` | §5 |
| G6 | `worker/host/task-actions.mjs`、`worker/host/change-summary.mjs`、`worker/main.mjs` | §6 |
| G7 | `worker/hooks/fleet-hooks.mjs`、`worker/observer/observer.mjs`、`editor/board-host-env.ts` | §7 |
| G8 | `worker/scheduler/fleet-scheduler.mjs`、`worker/store/fleet-store.mjs` | §8 |
| G9 | `editor/board-projection.mjs`、`editor/board-token-modal.ts`、`editor/board-tree-dom*.ts` | §9 |
| G10 | `editor/board.tsx`、`editor/board-task-modals.ts`、`src/panel-mini.tsx` | §10 |

---

## §1 元数据、文档与协议（G1）

### 1.1 `editor/protocol.d.ts` — 指标名联合类型不全（5020688124）
- 现状：`fleet.reportMetric` 的 `name` 只声明 `'first-frame-ms' | 'first-data-frame-ms'`，注释称仅两种；`editor/board.tsx` 的 `BoardMetricName` 与 `worker/main.mjs` 的 `BOARD_METRIC_NAMES` 已包含 `'snapshot-rpc-ms' | 'data-to-frame-ms'`。
- 要求：把四个名字全部纳入协议联合类型并更新注释；保持与 worker 白名单一致。补协议类型/测试断言（如有类型测试）。

### 1.2 `worker/github/pr.mjs` — PR 正文伪造测试结论（5020688129）
- 现状：`buildPrBody` 固定输出 `- 改动在 fork 分支 ... 上已完成本地单元测试` 和 `- [x] 本地单元测试通过`，工作流并未验证。
- 要求：未验证时不得勾选或宣称通过。默认勾选为空并明确标注"本地测试未在本工作流中验证（由维护者/CI 确认）"；只有调用方明确传入已验证结果（如 `testResult`/`verified` 参数）时才输出已通过。同步修改 `worker/github/pr.test.mjs`（断言默认未勾选、含未验证说明；传入已验证结果才勾选）。

### 1.3 `worker/github/pr.mjs` — Git 凭据 helper 参数形态错误（5020688137）
- 现状：push 参数为 `'-c','credential.helper=','-c',CREDENTIAL_HELPER_SNIPPET`，Git 2.56.1 报 `unable to parse command-line config`（exit 128）。探针确认前缀 `credential.helper=` 后 exit 0。
- 要求：第二个 `-c` 改为 `credential.helper=${CREDENTIAL_HELPER_SNIPPET}`（保留前一个清空继承 helper 的 `credential.helper=`）。同步更新测试断言（不得把 token 写进断言外的文件/日志）。可加一个不联网的 git 参数解析回归（用 `git -c ... config --get-all credential.helper` 或仅断言参数形态）。

### 1.4 `README.md` — 数据库路径与共享状态说明错误（5020704361）
- 现状：文档称数据库在 `plugins-data/<插件键>/fleet.db`，且"两种安装方式数据目录不同"；实际 `resolveDbPath` 固定用 `plugins-data/fleet-console/fleet.db`（不区分 publisher/插件键），同一 Orca profile 共享。
- 要求：改为实际默认路径 `plugins-data/fleet-console/fleet.db`；删除/更正"切换安装方式数据目录隔离"的说法，明确同一 profile 下共享；如实记录环境变量覆盖（`FLEET_CONSOLE_DATA_DIR` 等，见 §6.3 的 settings 转发实现）。
- 同时覆盖 1.5 的源码检出前置说明。

### 1.5 `README.md` — 源码检出前置条件缺失（5020704369）
- 现状：开发/测试段落直接 `npm install`、`npm test`，但运行面发布包不含 `package.json`、测试与 `testing/`，直接在安装包目录执行会失败。
- 要求：在 `npm install` 前增加"从上游源码仓库检出并在仓库根目录执行"的前置说明与工作目录；把测试/开发目录说明明确标为源码检出说明。

---

## §2 外围命令、状态栏与 git 读取（G2）

### 2.1 `worker/surface/commands.mjs` — 未知目录误报为盘上不存在（5020704481）
- 现状：`cleanupCommand` 无 taskId 时，`listed.count === 0 && listed.unknown > 0` 仍返回 `…——盘上没有待回收的目录。`；`stat` 因 `EACCES` 失败时路径可能仍存在。
- 要求：`unknown > 0` 时绝不能声称"盘上没有待回收的目录"；改为明确"未确认到可回收目录，仍有 N 条路径无法核实，请人工核验"之类文案，保留 gone/unknown 计数语义；`unknown === 0` 才可给出确认性结论。补测试：count=0/unknown>0、gone>0、两者都有、count>0。

### 2.2 `worker/surface/status-bar.mjs` — 恢复后残留"重新批准插件"提示（5020704519）
- 现状：`host !== null` 分支写 `tooltip: host.tooltip`，恢复为普通任务/隐藏时 patch 不含 tooltip，宿主保留旧 tooltip（仍提示重新批准插件）。
- 要求：普通任务提示（warn）分支与隐藏分支都显式设置正常 tooltip，覆盖掉宿主问题文案；补 host→warn 与 host→none 的测试断言 tooltip 已更新且不再含 reapprove/重新批准字样。

### 2.3 `worker/host/git-diff.mjs` — 单行超长可击穿分页体积上限（5020688233）
- 现状：按 `\n` 分行后整行塞进页，仅靠页数限制；超长单行可产生超限页或大响应。
- 要求：对超长单行做有界切块（例如每块 ≤ 2000~4000 字符，保留顺序与总行数上限），保证每页 ≤ 64KiB 且响应有界；或返回有界的"diff 过大请到终端查看"错误。实现须有明确上限并测试：单行 200k 字符下每页 ≤ 64KiB、页数与总响应有界（若选择错误路径则断言错误形状与提示）。保留现有分页/截断/闸门语义。

### 2.4 `worker/host/git-diffstat.mjs` — 不支持的 kill 信号（5020688242）
- 现状：超时处理 `child.kill('kill')`，Node 24 实测无效；`'SIGKILL'` 有效。
- 要求：改为受支持信号（`'SIGKILL'`），保留超时 reject 行为；补超时测试（可用注入 spawn/假子进程验证调用参数，或真实慢命令验证被终止且 promise reject）。

---

## §3 worktree 依赖通道与回收（G3）

### 3.1 `worker/host/worktree-deps.mjs` — 既有入口探测晚于源校验（5020688327）
- 现状：`ensureWorktreeDependencyChannel` 先 `stat` 源目录，再检查目标入口是否已存在并探测；源缺失时即使目标已正确链接也无法返回 preexisting 就绪状态，导致 `worktree.deps` 审计与 readiness 失真。
- 要求：先检测既有入口（lstat/自链探测/package 可见性），既有可用直接返回 preexisting，仅在需要新建链接时才校验源；保留源缺失/非目录错误路径。补测试：目标已存在且可用、源缺失时仍返回既有就绪；目标不存在且源缺失才报错。

### 3.2 `worker/host/worktree-deps.mjs` + `worker/surface/recycle.mjs` — 不完整扫描仍允许回收（5020688335）
- 现状：`scanDepsLinksViaWorktree` 在 `readdir` 失败时只记 sample 并继续，没有 incomplete 状态；`execute` 仅凭 `viaWorktree > 0` 阻止回收。存在"可搜索但不可列目录"的 `node_modules` 时扫描不完整，回收工作树会让依赖悬空。
- 要求：任一目录枚举读失败都返回明确的不完整状态（如 `incomplete: true` + 错误明细）；`recycle.execute` 在扫描不完整时拒绝删除 worktree 并返回可审计结果/audit kind（如 `deps_scan_incomplete`），不得执行 `worktree remove`。补测试：模拟主/scope 目录 readdir 失败→incomplete；回收遇到 incomplete 不删除。

### 3.3 `worker/surface/recycle.mjs` — detached HEAD 新提交被误回收（5020704495）
- 现状：`assess` 仅检查工作树干净与存储分支 `fleet-agent/agent-T-1` 是否并入主线；用户 detached 并提交新 HEAD 后，路径检查通过、ancestry 检查仍测旧分支，随后删除 worktree 与旧分支会丢未合并提交。
- 要求：校验工作树实际 `HEAD`（含 detached）是否已并入主线；若当前 HEAD 未合入则跳过（给出原因），不得删除；若 detached 且 HEAD 已合入可安全回收（仍需满足其他条件）。补测试：detached + 新未合并提交→跳过；detached + HEAD 已合并→可回收；普通分支行为不回退。

### 3.4 `worker/surface/recycle.mjs` — 未核实仓库归属仍清扫依赖壳（5020704509）
- 现状：skipped 分支在 `item.worktreePath` 存在时直接 `sweepDepsShell`，未要求已核实的 in-scope 仓库归属。
- 要求：只有确认仓库归属且路径在受管范围内才允许清扫壳；`repo_unresolved`/归属不明时保留目录并在 detail/audit 说明跳过原因。补测试：归属未解析时壳目录不被删除。

---

## §4 草稿任务与 PR 映射（G4）

### 4.1 `worker/handlers/draft-task.mjs` — 超时护栏不覆盖 setup 且清理被阻塞（5020688146）
- 现状：`withHardTimeout` 只包 `runDraftSession`，setup（项目读取等）与 pending terminal read 可让实际耗时超过 60s；超时后清理等待下一轮轮询。
- 要求：以请求开始时刻计算唯一绝对 deadline，将取消信号/截止时间传入会话（包括 setup 前剩余预算）；超时时立即停止终端（close/kill）并尝试删除提示词文件，不等待下一次 polling；保持 `error:'timeout'` 返回形状。补测试：慢 setup / 挂起 terminal.read 下总耗时受控且 terminal.close 与文件清理被调用，不等待下一 poll。

### 4.2 `worker/handlers/draft-task.mjs` — 共享固定提示词文件并发冲突（5020688157）
- 现状：所有请求共用 `fleetDispatchPromptPath('fleet-draft', ...)`，并发时互相覆盖，finally 删除可能删掉别的请求文件。
- 要求：每次调用分配唯一路径（如 `mkdtemp` 私有目录或唯一文件名），仅清理本次调用创建的目录/文件；失败路径也不得删除他人文件。补测试：两次并发/交错调用的 prompt 路径不同，各自只清理自己的。

### 4.3 `worker/handlers/draft-task.mjs` — 选择远程 workspace（5020688169）
- 现状：`pickWorkspaceId` 取 `list[0]` 或仅按 projectId 匹配，未过滤本地 workspace，可能把本地草稿会话发到远端。
- 要求：遵循 runner 既有的 local-host 规则（检查现有 `orca-runner.mjs` 的本地判定字段/函数并复用或同口径实现），只在本地 workspace 中选择；无本地候选时返回 `no_workspace`；不得隐式传附件到远端。补测试：列表首个为远端、次个本地→选本地；仅远端→`no_workspace`；验收无候选不调 terminal.create。

### 4.4 `worker/host/pr-map.mjs` — 原型链键误命中（5020688276）
- 现状：`base[key]`、`map[key]` 直接查普通对象，`constructor`/`toString` 等会命中原型。
- 要求：所有查找用 `Object.hasOwn` 或改用无原型字典；`resolve('constructor')` 等缺省映射不得命中不完整条目；`list`/`upsert`/`remove` 同步修正。补测试覆盖 `constructor`、`__proto__`、`toString`。

### 4.5 `worker/host/pr-map.mjs` — RMW 并发丢更新（5020688288）
- 现状：worker 独立处理请求，`upsert`/`remove` 读 `kvGet`→改→`kvSet` 非原子；SQLite 仅单条 KV 语句原子，两个并发写会丢一个。
- 要求：为两类变更提供跨并发请求安全的序列化或原子 store 变更（优先扩展 store 的原子 KV 变更/事务能力；若无法扩展，至少使用跨调用共享锁/乐观重试且真正覆盖并发 worker 场景）。不得只做单实例 Promise 队列而不解决共享存储竞争（需说明并测试其有效性；SQLite 下可用 `BEGIN IMMEDIATE` 事务式 `mutateKv`，fake store 走串行队列）。补测试：并发 `Promise.all([upsert A, upsert B])`、并发 upsert+remove 不丢映射/不破坏 tombstone 计数；异常后锁不中毒。

---

## §5 运行器与用量采集（G5）

### 5.1 `worker/host/orca-runner.mjs` — 提示词文件可预测路径 symlink 写入（5020704385）
- 现状：`<tmpdir>/fleet-dispatch/<taskId>.prompt.txt` 可预测；`writeDispatchPromptFile` `mkdir(recursive)` + `writeFile` 跟随已有符号链接，攻击者可预建目录/链接让写入落到目标文件。
- 要求：不得跟随已存在条目：使用仅当前用户可创建/修改的私有目录（如 `mkdtemp` 目录 `0o700`）或校验目录 lstat 归属与无 group/world 写权限；文件用独占创建（`wx`）或等价防护拒绝已存在链接/文件。保留 `fleetDispatchPromptPath` 对外契约时同步更新调用方（scheduler 清理、draft 等）；清理只删自己的文件。补测试：注入 fs 断言标志/权限；可在支持环境创建真实 symlink 验证不写入目标（Windows 无权限时条件跳过并保留 fs 注入测试）。

### 5.2 `worker/host/orca-runner.mjs` — 非无头 resume 文本契约与目标终端不一致（5020688264）
- 现状：非无头 `resume` 仅在 `opts.answer` 且 `payload.paneKey` 时发送文本；且发往 `payload.paneKey`，但 `host.agent.resume` 可能创建新终端并返回 `result.terminalId`/返回 `paneKey = result.terminalId ?? payload.paneKey`。
- 要求：接受与无头一致文本来源（`task.text ?? opts.answer` 等既有 headless 取值顺序），发往 `result.terminalId ?? payload.paneKey`；返回 paneKey 同源。补测试：task.text 带文本、opts.answer 优先级、新 terminalId 时 sendText 目标是新 id、旧 pane 兜底。

### 5.3 `worker/host/orca-runner.mjs` — `pollEvents` 重读尾部残留 pending（5020704421）
- 现状：`pollEvents` 持久 state 未在解析前清 `pending`/`pendingLines`，上一轮残留影响本次重读重组；`pollTaskEvents` 已清零。
- 要求：在每次 read 后解析前清空 `pending` 与 `pendingLines`（与 `pollTaskEvents` 一致），保留单次 read 内折行重建；补测试：两次含截断行的 tail 重读结果稳定、不串接。

### 5.4 `worker/host/orca-runner.mjs` + `worker/host/usage.mjs` — TUI 用量只读最近 workspace（5020688318）
- 现状：`pollUsage` 仅取最近一条 launched 的 `runId` 作为 workspaceId；同一任务早期 workspace 的会话 token 从求和中消失；`getUsage` 无 workspace 作用域。
- 要求：对任务时间线中所有 `launched` 事件记录的 runId/workspaceId 求和（去重 sessionId 防同会话跨 workspace 双计）；保持增量入账（`computeUsageCredit`/调度器只增不减）与 per-task catch 不变；因改变存储用量口径，先按现有已入账基线对账再入账（观测总和减已入账，差额只增；若历史基线大于观测不倒扣）。可扩展 `usage.mjs` 纯函数（如 `sumWorkspacesSessionTokens`）单点实现。补测试：旧 workspace 会话仍计入；重跑新 workspace 增加正确；相同 sessionId 去重；旧基线已入账不重复；单任务读取失败跳过不影响其他任务。

---

## §6 动作面、变更摘要与入口配置（G6）

### 6.1 `worker/host/task-actions.mjs` — timeoutSec 归一化为 0（5020688299）
- 现状：校验 `>0` 有限数后 `Math.round`，`(0,0.5)` 变成 0 秒。
- 要求：要求正整数，或归一化后至少 1 秒（推荐要求正整数并给清晰错误）；补测试 0、负数、0.4、NaN、Infinity 均拒绝，1/900 接受。

### 6.2 `worker/host/task-actions.mjs` — paused 答复不走 queued detail.text（5020688307）
- 现状：paused + answer 直接 `terminal.sendText` 后 `transitionTask('queued',{reason:'answered'})` 不带 `detail.text`；failed 答复走 `detail.text` 由调度器续跑/回退派发使用。与 §8.3、§5.2 配套。
- 要求：paused answer 改为与 failed 相同的 queued `detail.text` 交付路径：入队 transition 携带 `detail:{from:'paused',to:'queued',text}`（保留 reason `'answered'` 或按状态机/调度器统一口径），不再直接向旧终端 sendText（避免双投）；记录副作用保持一致。调度器在续跑/回退 launch 时消费该文本（见 §8.2/§8.3）。补测试：paused 答复不调用 sendText、transition 带 detail.text、返回 ok；failed 分支不回退；inject 仍直接 sendText。

### 6.3 `worker/main.mjs` — 生产环境配置不生效（5020704432）
- 现状：Orca worker 启动器只传环境变量白名单，不含 `FLEET_CONSOLE_*`；`resolveDbPath`/`resolveHeadlessModelDecision`/`resolveDispatchFailureWindowMs` 只读 `process.env` 与测试 `overrides`，生产无法配置。
- 要求：通过受支持通道取配置（优先 `orca.settings.get` / `orca.storage.get` 可配通道，与 `globalLimit`/`allowLocalDirectGit` 同模式；如声明 settings 键需同步 `orca-plugin.json` 的 `contributes.settings` 与 capabilities，保持 README 一致），或显式转发这些环境变量（若插件无法影响宿主启动白名单，则实现 settings/storage 读取并作为 override 来源；保留已有 env 覆盖供单测/兼容）。解析优先级明确：显式测试 overrides > settings/storage > env > default，且需审计脏值/拒绝口径尽量保持一致。补测试：用 fake orca.settings/storage 提供 db dir、headless model、dispatch window，断言 activate 实际采用（scheduler config / dbPath / headlessModel）；非法值回落默认。

### 6.4 `worker/main.mjs` — 事件映射仅凭 workspace 兜底导致误收口（5020688350）
- 现状：`resolveAgentEventTaskId` 先比终端键，再无条件用 workspace 键兜底；若事件终端身份与最新 launched 冲突但 workspaceId 相同，仍会映射并可能把当前任务误收口。
- 要求：仅当可比终端身份不可用（事件无终端键，或最新 launch 无终端字段）时才使用 workspace 兜底；事件终端身份与最新 launched 冲突时拒绝映射（返回 null）；旧终端事件不得命中新 launch。补测试：同 workspace 但旧 paneKey→null；最新 launched 无 paneKey 时 workspace 兜底仍可用；正常匹配不回退。

### 6.5 `worker/main.mjs` — 内存 store 时间戳与 SQLite 不一致（5020704443）
- 现状：内存 `transitionTask` 进入 running 只在 startedAt 缺失时设置；进入 queued 不清 startedAt/finishedAt；进入 done/failed 仅设 finishedAt。
- 要求：对齐 SQLite 实现：进入 queued 清空 `startedAt` 与 `finishedAt`；进入 running 设置新的 `startedAt`（并清 finishedAt，按 SQLite 口径核对）；进入 done/failed 设置 `finishedAt`。补测试多次 queued→running→done/failed 及再入队的时间戳状态。

### 6.6 `worker/host/change-summary.mjs` — 摘要限制跨 run 误判（5020688221）
- 现状：先对全部历史 summaries 检查 settled/maxRevisions/refresh 冷却，再找当前 run；新 run 会被旧 run 摘要挡住，或 revision 编号/冷却跨 run 错算。
- 要求：先确定当前 run（最新 launched 的 runId/事件归属），仅对该 run 的 summaries 应用 settled、revision 上限、刷新冷却与 revision 计数；历史摘要保留作历史；写入的新摘要带当前 runId。补测试：上一 run 已有 summary 不阻挡新 run 首条；同 run 达上限后不再写；冷却只对当前 run；历史保留且 revision 从当前 run 起算（按既有契约确认新 run 是否从 1 或 continue，需与现有测试/字段语义一致，优先保留清晰可测的 per-run 计数并记录）。

---

## §7 护栏钩子与观察者（G7）

### 7.1 `worker/hooks/fleet-hooks.mjs` — 段分隔符被当空白合并（5020688180）
- 现状：`lexShellText` 先判 `/\s/` 再判 `SEGMENT_BREAKS`；换行在 `SEGMENT_BREAKS` 中却被先吞成空白，`git reset --soft HEAD~1\necho --hard` 合并成一段并误命中 `reset --hard` 拒绝。
- 要求：先处理段分隔符（含 `\n`/`\r`）再处理空白，保证跨行两段独立判定；补测试：`git reset --soft HEAD~1\necho --hard` 放行，真实 `git reset --hard` 仍拒绝，`;`/`|`/`&`/`<`/`>`/括号行为不回退。

### 7.2 `worker/hooks/fleet-hooks.mjs` + `editor/board-host-env.ts` — 路径正则 ReDoS（5020704167）
- 现状：两处 POSIX 路径噪声过滤 `/^\/(?:[A-Za-z0-9._~-]+\/?){2,}$/` 指数回溯；Node 24 实测 28 字符 `"/"+"a"*27+"!"` 超 3 秒。答案文本可进入事件投影并在截断前运行。
- 要求：重写为要求组件间显式分隔符的线性正则（如 `/^\/(?:[A-Za-z0-9._~-]+\/)+[A-Za-z0-9._~-]+\/?$/` 或等价），两处必须保持同一谓词/同源 parity（可抽共享常量或测试对拍）；保持真实 POSIX 路径命中与普通文本不误伤。补 ReDoS 回归测试（28+ 字符恶意串耗时受限，如 < 50ms 或仅断言不超时）与 parity 测试（worker predicate 与 board-host-env 结果一致）。该文件归本组维护，G9/G10 不改 `board-host-env.ts`。

### 7.3 `worker/hooks/fleet-hooks.mjs` — 提示词前缀误判 Fleet 归属（5020688188）
- 现状：`findTaskByDispatchPrompt` 用 `own === prompt || prompt.startsWith(own)`；任务 prompt 为 `"Fix"` 时无关提示 `"Fix logging"` 也被追加 Fleet 收尾指令。
- 要求：只匹配已注册 Fleet 派发（精确匹配 `tasks.prompt`，或采用明确的注册/启动标记如提示词文件路径/派发标识，不能任意前缀）；非 Fleet 提示原样 `next()`；多条精确命中仍取 updatedAt 最新。补测试：`"Fix"` 任务不得匹配 `"Fix logging"`；精确匹配仍追加指令并审计。

### 7.4 `worker/hooks/fleet-hooks.mjs` — 存储读取失败误拒无关 agent（5020688199）
- 现状：`handleAgentToolBefore` 先 `resolveRunningTask`，`listTasks/listEvents` 抛错时异常逃出，manifest `onError:'deny'` 拒绝所有工具，包括用户无关终端。
- 要求：Fleet 归属建立不依赖这次易失败的查询：在处理器闭包内维护已识别 Fleet 终端/workspace 的缓存（如成功解析或 `agent.prompt.before` 精确命中后登记；注意容量有界且不误登记非 Fleet）。`resolveRunningTask` 抛错时：若事件命中已知 Fleet 归属→保持 fail-closed（继续抛错或返回 deny，保留 onError deny 语义）；否则放行 `next()`（不拖累无关 agent）。同时保留既有正常路径与 F-304/F-302 行为。补测试：store 抛错 + 未知终端→放行；先通过正常路径或 prompt 钩子识别该终端后 store 故障→仍拒绝/抛错；workspaceId 归属同样覆盖。

### 7.5 `worker/hooks/fleet-hooks.mjs` — 回合上限用任务累计而非当前 run（5020688210）
- 现状：`store.getUsage(taskId).turns` 是生命周期累计，续跑后仍 `used >= maxTurns`，新一轮首个工具即被拒；违反 `runner-contract` 每轮新回合预算。
- 要求：按当前 run 统计已用回合（优先按匹配的 launched runId 计数当前 run 的 `tool_call` 事件；兼容无 runId 的旧数据时可用基线差值），保持 `updateUsage({turns:1})` 累计用于报表；拒绝/审计/`needs_you` 的 turns 采用当前 run 计数。补测试：历史累计 ≥maxTurns 但新 run 计数 0 时放行并继续累计；当前 run 达上限拒绝；多轮续跑每轮独立预算；无 launched/旧事件兼容不崩。

### 7.6 `worker/observer/observer.mjs` — 事件去重键缺 runId（5020704455）
- 现状：`eventRowKeyOf`/`dedupeEventRows` 键为 `kind|body`，不同 run 中相同内容事件被折叠掉。
- 要求：键包含 event 的 `runId`（无则空串），同 run 重复仍折叠，不同 run 相同内容均保留；补测试。

### 7.7 `worker/observer/observer.mjs` — 对账审计与交付重试耦合（5020688364）
- 现状：`reconciledKeys` 在 `appendAudit` 后、`onAgentEvent` 前入集合并永久跳过；交付抛错被吞后不再重试，任务卡 running。
- 要求：审计去重与交付确认分离：每 taskId+startedAt 审计只记一次；交付失败且任务仍 `running` 时后续对账继续重试；仅在交付成功（或确认任务已不 running）后确认交付并停止重试。补测试：首次交付抛错→任务仍 running，下一轮再次调用 onAgentEvent 且审计只一条；交付成功/任务已收口后不再重试；重复 running 对账不重复审计。

---

## §8 调度器与存储（G8）

### 8.1 `worker/scheduler/fleet-scheduler.mjs` — 头部错误 result 被判 done（5020688377）
- 现状：`ingestBatch` 收口只看 `event.isError === true`；`subtype:'error_max_turns'`/`terminal_reason:'max_turns'` 未置 isError 时发 `done` 迁 `wait_review`。
- 要求：统一使用共用的 `isHeadlessResultError(event)`（已由 `orca-runner.mjs` 导出，含 is_error/subtype error*/terminal_reason max_turns/turn_limit/failure 等口径）判定 routed state 与 failure detail（错误时带 signal/detail 证据）；成功不变。补测试：error_max_turns/max_turns 迁 failed 且 detail 取证；isError 行为不回退。

### 8.2 `worker/scheduler/fleet-scheduler.mjs` — 超时续跑前未停旧进程（5020688390）
- 现状：`enforceTimeouts` 仅改状态，不停止超时 agent；替换进程启动期间旧进程仍可编辑/提交同一 worktree，旧终端直到新 launch 成功后才关。
- 要求：自动续跑（以及需要收口的超时路径）先停止旧进程并确认停止，再 requeue/启动替换：调用 `runner.cancel`，并用 `runner.closeTaskTerminals`（缺省则既有 close/默认行为）确认全部终端关闭；若停止/关闭失败或未确认，不得入队自动续跑（转 failed 如 `timeout_stop_unconfirmed` 并记审计/事件，保留旧终端清理尽力而为）。不得编辑 `orca-runner.mjs`（该组归属 G5；用既有 RunnerPort 能力实现）。补测试：fake runner 记录 cancel/close 先于 queued 与下一轮 launch；关闭返回 failed 时任务不自动续跑、不进 queued；正常路径自动续跑次数/事件不回退。

### 8.3 `worker/scheduler/fleet-scheduler.mjs` — 回退 launch 丢失排队答复（5020688406）
- 现状：`planResumeDispatch` 在无会话锚点/不可续跑时返回 null，`launchClaimed` 回落普通 launch 只带原 prompt；queued transition 的 `detail.text`（failed/paused 答复）被静默丢弃。
- 要求：独立于 `runner.resume` 是否可用来读取并保留最后一条入队（`answered`/`resumed_by_user`）的 `detail.text`；当走回退 launch（含 session 缺失、resume 抛错回落）时把答复正文合并进新 launch 的 prompt（清晰分隔、不破坏 wrap-up 幂等标记；不得改写库中任务原始 prompt），无答复时行为不变。与 §6.2 paused 答复走 detail.text 配套。补测试：无 sessionId 的 answered/resumed_by_user 队列项回落 launch 时 prompt 含答复；正常有锚点 resume 不重复附带；无答复不变。

### 8.4 `worker/scheduler/fleet-scheduler.mjs` — 派发后审计失败误判派发失败（5020704465）
- 现状：`appendAudit('launch',...)` 等派发后记账位于捕获 runner.launch 失败的大 try 内；审计抛错会走 catch 把已成功启动的任务迁 failed(launch_failed) 并关终端。
- 要求：将 post-launch bookkeeping（setTaskWorktree/appendEvent('launched')/appendAudit 等）与 runner.launch 分类隔离：launch 成功后的记账失败各自尽力捕获/记录（不改变已启动状态、不关闭已启动终端），仅 runner.launch 真失败才按 launch_failed 收口。补测试：runner.launch 成功但 appendAudit 抛错→任务仍 running/launched 计数正确、不写 launch_failed；runner.launch 抛错行为不回退。

### 8.5 `worker/store/fleet-store.mjs` — creditRunUsage 并发/高水位/未知态（5020688418 / 5020688430 / 5020688450）
- 现状：
  - 在事务外读 `charged_turns/charged_tokens`，并发调用可重复加账，且更新是 `charged += delta` 而非高水位；
  - 两者 delta 为 0 时直接返回，首次观测 0 不落库，`charged_*` 仍 null（未知态丢失）；
  - 更新 tasks 时 turns/tokens 总是同时加，未观测字段（null）也写成 0，板面把未知显示成 0 并计入平均。
- 要求：在单个写事务内（`BEGIN IMMEDIATE`/现有 tx 包装）读取 charged 高水位并计算；只对确实有观测的非 null 字段更新 charged 与 tasks 对应列，高水位改为 `max(原高水位, 观测值)`，tasks 增减量只用正向差值；首次观测 0 也必须持久化（记录已知 0，不增加总量），跳过写入只允许发生在"不会丢失已知/未知状态"时；未观测字段保持 null（未知），`updateUsage` 已有口径对齐。无 run 回落 `updateUsage` 时同样只传有观测字段，保留 per-task 语义。补测试：并发 credit 不重复入账；首次 `{turns:0,tokens:0}` 后 charged/known 状态落库且 totals 不增；第二次部分字段 null 不清零/不置零；观测高水位/下降/上升；单字段观测只改对应列。

---

## §9 编辑器：投影、Token 回执与作战地图树（G9）

### 9.1 `editor/board-projection.mjs` + `editor/board-token-modal.ts` — 清除回执误报"本来就没有"（5020704179）
- 现状：`tokenClearReceipt` 在 `confirmedAbsent === true` 且 prior 未知时分支为 `noop`（"本机本来就没有这条键"），即使实际删掉了已有 token；后续状态刷新无法证明先前状态。
- 要求：新增/区分"确认当前不存在、清除前状态未知"结果（如 outcome `'absent'`/`'absent_prior_unknown'`，标签与说明明确"当前已不存在，无法确认先前是否有"）；`noop` 仅当有确证先前不存在（`presentBefore === false && confirmedAbsent === true` 等）时使用；legacy `{cleared:false}` 无证据时的口径也遵循"先确证才 noop"，避免虚报。同步 `editor/board-token-modal.ts` 的 outcome union/类型与展示，更新 `board-projection.test.ts`/`board-token-modal.test.ts`（或相关 board 测试），覆盖 prior true/false/undefined/null 与 confirmedAbsent true/false、cleared 各组合。

### 9.2 `editor/board-tree-dom-nodes.ts` + `board-tree-dom-types.ts` — 动作按钮对齐 `CardActionSpec`（5020704233）
- 现状：`TreeCanvasActionSpec = {id,label,tone}` 与 `cardActionsFor` 返回的 `CardActionSpec {action,label,className,test,opensDrawer?,twoStep?}` 不一致；渲染用 `spec.id` 得到 `data-action="undefined"`，点击发的 action 无效，且未保留 opensDrawer/twoStep 行为。
- 要求：类型与渲染器统一对齐 `CardActionSpec`（用 `action` 作为 data-action/回调动作名；样式类取 `className` 或映射现有 act-btn 样式）；`opensDrawer` 动作通过提供的 drawer 回调打开（不直接发 action），`twoStep` 动作走 `onArmCancel`/`cancelArmed` 语义（首点武装、再点执行取消），普通动作走 `onAction`。同步传入树渲染的 callbacks 契约（`board.tsx` 由 G10 保持/适配，避免改 board.tsx 造成冲突：本组只改 tree 文件，保留现有导出兼容；如必须改 `board-tree-dom*.ts` 类型在 G9 内完成）。补测试在树测试或新 tree-dom 测试：data-action 不为 undefined；每类动作点击路径正确；opensDrawer 不触发 action；twoStep 首点武装不发请求、再点发 cancel。

### 9.3 `editor/board-tree-dom-nodes.ts` — 依赖徽标硬编码 0/N（5020704221）
- 现状：pill 的 r2 文本用 `dependsOn.length` 拼 `依赖 0/${depCount}`，未用投影 `dependencyView`；缺失上游也不计入 satisfied，且无法反映实际满足数。
- 要求：使用 `task.dep`（projectTree 已挂 `dependencyView` 结果）或调用 `dependencyView` 渲染真实 badge（如 `依赖 ${satisfied}/${total}` 或既有 badge 文案，保持与卡片/投影一致；缺失上游仍算未满足）。补测试：全满足/部分满足/含快照外上游/无依赖。

### 9.4 `editor/board-tree-dom-nodes.ts` + `board-tree-dom.ts` — 依赖边只画第一条（5020704246）
- 现状：`buildEdges` 只找 subtasks 第一条 dependsOn 的第一个上游，且只从 projectTasks 找目标；投影已枚举 `tree.edges`。
- 要求：遍历投影中的依赖关系（`edges`）绘制所有两端节点都有可见坐标的边（跨项目/快照外缺坐标跳过）；保留原 flow/plain 边与母线样式；避免重复边。补测试：多依赖/多条边全部生成；缺端点边不画。

### 9.5 `editor/board-tree-dom.ts` + `board-tree-dom-layout.ts` — 布局/渲染未用投影（5020704254）
- 现状：`computeLayout` 和 `render` 从完整 snapshot 过滤项目/任务构建树，忽略 `projTree` 的筛选/匹配/可见节点/归一化祖先关系；选项目 P2 后 P1 任务仍显示，搜索/泳道过滤同样失效。
- 要求：以投影 `projTree.projects`（含 roots/children 归一化关系、matched/context、visible）与对应可见节点驱动布局与渲染，包括项目行、根任务、子任务层级、跨项目/孤儿/环归一化结果；完整 snapshot 仅用于需要未过滤总量的操作（如根卡总项目/在飞计数等按既有投影/快照口径清楚区分）。保持折叠语义（treeRows/单路径展开）不回退。补测试：按项目/搜索/泳道筛选后画布只含投影可见节点；归一化父子关系正确；done 开关仍有效；空结果状态合理。

### 9.6 `editor/board-tree-dom.ts` — 折叠判定用错子任务且只能双击（5020704265）
- 现状：项目/任务 pill 的 `dblclick` 条件用当前展开任务的 subtasks 判断（非被点击任务）；任务无独立展开控件，点击先开抽屉。
- 要求：折叠条件检查被点击 `t.id` 自身是否有子节点；提供不先打开 drawer、不重建点击节点的展开/折叠控件（如按钮或双击按自身 children），保持项目/任务折叠状态回调；避免事件冒泡触发点击打开 drawer。补测试：有子任务的任务显示/响应折叠控件且不触发 onNodeClick；无子任务不显示；多任务场景折叠目标正确。

### 9.7 `editor/board-tree-dom.ts` + `board-tree-dom-nodes.ts` — 依赖箭头解析脆弱（5020704279）
- 现状：`buildEdges` 返回 `Edge` 不含明确目标，`render` 用 `depEdge.ids.split(',').pop()` 猜依赖终点并找箭头。
- 要求：在 `Edge` 返回显式依赖目标字段（如 `depTo`/`depFrom`），`render` 用该字段定位箭头；多依赖边时每个可绘制的依赖边正确箭头位置（或按契约绘制）。补测试验证显式字段与箭头目标。

### 9.8 `editor/board-tree-dom.ts` — 键盘事件未校验 target（5020704292）
- 现状：每个节点 keydown 监听不检查 `e.target === node`，子按钮上的 Enter/Space 会冒泡触发节点 click。
- 要求：仅 `e.target === node` 时处理 Enter/Space 并 preventDefault 模拟点击；子控件自行处理激活；补测试：聚焦子动作按钮按 Enter 不触发 onNodeClick，节点自身键盘激活仍工作。

---

## §10 编辑器：弹窗焦点、Token 输入守卫、看板并发与状态（G10）

### 10.1 `editor/board-task-modals.ts`（及用到的弹窗层） — 弹窗焦点未迁移/恢复（5020704195）
- 现状：`buildNewTaskModal`（~105）与 `buildDispatchModal`（~305）等覆盖层打开不移动焦点、关闭不恢复，焦点留在背景或丢失；同样口径适用于 token modal 及抽屉等覆盖层（至少修复新任务/拆单弹窗与派发弹窗、token 弹窗）。
- 要求：弹窗打开时把焦点移入弹窗（优先首个可交互控件/标题可聚焦容器），关闭/Escape 后恢复到打开前元素（若仍连接）；背景焦点陷阱符合可访问性（Tab 循环可选但必要）；不得破坏现有 data-testid 与渲染结构测试。补测试：记录 opener，打开后 activeElement 在弹窗内，关闭后回到 opener；连续打开/关闭不丢焦点；Escape 关闭同样恢复。

### 10.2 `editor/board-token-modal.ts` — Enter 提交绕过 clearing 守卫（5020704209）
- 现状：`tokenClearing` 为 true 时按钮禁用，但 input Enter 仍调用 `submitGithubToken`；handler 仅检查 `tokenSubmitting`，可与清除并发写。
- 要求：共享提交守卫包含 `tokenClearing || tokenSubmitting`，键盘与按钮/表单路径一致；清空/提交进行中不可发起另一写；提交函数自身也 guard，防其他入口绕过。补测试：clearing 时按 Enter 不调用 setGithubToken/clear 逻辑；submitting 时同样；结束后可提交。

### 10.3 `editor/board.tsx` — 抽屉清理区不随任务终态出现（5020704296）
- 现状：打开抽屉时按初始任务状态决定是否拉取清理提示；快照更新后选中任务变为 done/failed，清理区未出现，需关闭重开。
- 要求：`applySnapshot` 重绘时对选中任务的终态新可用 section（清理提示等）进行对账/触发读取（避免重复请求；任务离开终态或切换选中时正确重置）；关闭重开仍正常。补测试：抽屉打开时任务从 running→done 后自动出现清理区/请求；重复快照不刷请求；切换选中不串数据。

### 10.4 `editor/board.tsx` — 刷新错误状态渲染后仍残留（5020704323）
- 现状：`refresh` 失败在 `frame.failed` 后调用 `render()`，visible error 要等下一次 render 才更新；guard 可能跳过相同快照的后续成功渲染，导致错误滞留。
- 要求：失败态渲染前更新/失效渲染 guard（reconcile frame/error 状态），确保错误立即可见；成功全量快照后能清除错误并正常重绘，即使快照内容相同；避免重复无用渲染。补测试：refresh 失败立即展示错误；后续成功刷新（即便相同快照）错误消失/界面更新；guard 不误跳过错误清除。

### 10.5 `editor/board.tsx` — 拆单提交循环读取被替换的 plan（5020704336）
- 现状：`submitSplitPlan` 在多次 `await createTask` 间读取闭包里的 `splitPlan`；期间 `openSplitModal` 替换 `splitPlan/ splitIndex`，旧提交循环会提交新 plan 的任务。
- 要求：提交开始时捕获本次已确认计划的快照（及索引/父任务映射），整个循环只操作该快照，不受后续 `openSplitModal` 覆盖影响；完成/错误处理基于本次快照；可考虑提交中禁止替换或释放创建态但不破坏 UX。补测试：延迟 createTask A0 时关闭并打开 B 计划，A0 完成后只提交 A1，绝不提交 B1；B 计划自身提交正常。

### 10.6 `editor/board.tsx` — 答复/注入完成后误清用户新输入（5020704353）
- 现状：`runActionOn` 成功后无条件清 `injectText`；若请求期间用户已输入新文本（同任务或切换任务），新输入被清掉。
- 要求：清空仅当提交时的草稿（originating task + 提交文本）与当前状态仍一致；请求开始后新输入的文本保留（包括同一任务的新文本、切换任务后的输入）；失败/动作路径保持原语义。补测试：提交 A 文本，pending 时改为 A 新文本/切换 B 输入，完成后保留新输入；未改动的旧草稿仍被清空。

### 10.7 `src/panel-mini.tsx` — 截断帧提前标记 ready（5020704379）
- 现状：mini 面板收到 `frame.truncated === true` 时调用 `writeReady(true)` 并 scheduleRefresh，尚无完整快照就显示空队列；空白可能被误读为无任务。
- 要求：仅在收到完整快照后标记数据就绪；截断帧保持 ready=false 并继续刷新，待全量快照到来再 ready；或将空队列文案严格门控在真实完整快照上。补测试：初始无快照+截断帧→不显示 ready/不宣称空队列；随后完整快照→ready 且展示数据；刷新失败保持原语义。

---

## 验收总门

- 各组改动合并到独立仓 `main` 后：`npm test` 全绿（vitest 全量，约 70 文件），不减少测试数量或放宽断言。
- 新增/修改测试必须覆盖上述每个 finding 的回归点；安全类（5.1/4.5/6.3）需有独立负例。
- 发布前：`orca plugin validate/check/inspect` 通过；运行面包（含新图片资产）重新打包、校验和更新、版本 `0.1.1`、tag `v0.1.1` 发布；社区目录刷新后上架页显示作战地图 cover/screenshots。
