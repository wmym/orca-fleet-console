# Fleet Console —— 多任务派发作战地图（orca 插件）

> 本文是插件的开发与实现说明（源自开发期的插件 README，按 2026-12-08 的宿主 1.4.295 核对；
> 之后仍持续有修复波次，细节以实现为准）。文中引用的 PRD / 设计稿 / 验收记录不随本仓库分发，
> 回归与实现说明见同目录 docs/。

---

## 1. 这是什么形态的插件

| 项            | 值                                                                                                                                     | 出处                                                                                                   |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 执行形态      | `trusted-worker`（非沙箱，可 spawn git/gh，不进官方 catalog）                                                                          | `orca-plugin.json:3`                                                                                   |
| manifest 版本 | `manifestVersion: 2`，`pluginApi: 1`                                                                                                   | `orca-plugin.json:2,9`                                                                                 |
| 插件 id       | `fleet-console`；**dev 加载后实际 key 是 `local.fleet-console`**                                                                       | `orca-plugin.json:4` + orca `docs/reference/plugin-authoring.md:620`（开发文件夹按 `local.<id>` 加载） |
| 版本要求      | `engines.orca >= 1.4.291`（实测宿主 1.4.295）                                                                                          | `orca-plugin.json:8`                                                                                   |
| 能力面        | `workspace:read/create`、`agent:read/launch`、`terminal:send/read`、`notifications:show`、`storage:own`、`settings:own`、`secrets:own` | `orca-plugin.json:57-68`                                                                               |
| 贡献点        | 1 个 panel、1 个 customEditor（`.fleet`）、1 个 newFile、1 个 statusBar 项、2 条命令、2 个 hook、订阅 `agent.status.changed`           | `orca-plugin.json:11-56`                                                                               |

目录布局（`plugins/fleet-console/`）：

```
orca-plugin.json          manifest（贡献点与能力声明，改这里要重新 dev load）
shared/                   契约层：状态机 / 桥协议 / store 契约（worker、editor、测试三方共用）
worker/main.mjs           worker 入口：接线 store/runner/scheduler/observer/hooks/请求面
worker/store/             node:sqlite 存储层（7 业务表 + 迁移账本，schema v3）
worker/scheduler/         调度器：入队审批、并发上限、认领、超时、熔断、事件回流
worker/host/              宿主桥：orca-host（窄接口）→ orca-runner（底座）→ task-actions / git-diff / git-diffstat
worker/hooks/             护栏钩子：workspace.create.before / agent.tool.before
worker/github/            fork+PR 通道（execFile git push + REST POST /pulls）
worker/observer/          快照合成与推送（限速、裁剪、unseen）
editor/                   看板 UI（customEditor 入口 + 投影纯函数）
src/panel-mini.tsx        右栏迷你面板（F-504 已接真数据）+ src/mini-projection.mjs 视图模型投影
testing/orca-stub.tsx     vitest 里替 `orca` 模块打桩
docs/                     二次开发与回归归档文档
```

---

## 2. 安装与加载

在 orca 仓库根执行（Windows / macOS / Linux 同）：

```bash
orca plugin dev load plugins/fleet-console
```

- 插件含代码，首次加载会返回 `approval_required`，并列出将要授予的能力；按提示带
  `--approve <fingerprint>` 重跑一次即可。之后改代码由文件监视自动重载
  （加能力或升执行形态需要重新审批）。
- 等价的图形路径：Settings → Plugins → **Turn on plugins** → **Development folders…** 加入本目录 → Review & enable。
- 加载后的插件 key 是 `local.fleet-console`，它会覆盖同名已安装副本。
- 常用运维命令：

```bash
orca plugin dev reload plugins/fleet-console   # 监视器漏改（网络盘 / WSL 目录）或改了命令/快捷键时手动重载
orca plugin logs local.fleet-console           # worker 的 orca.log 输出与错误
orca plugin dev unload plugins/fleet-console   # 卸载（数据目录不动）
```

### 看板入口

看板是 **customEditor**，靠 `.fleet` 文件打开：

1. 已有文件：在 orca 里打开任意 `.fleet` 文件（例：仓库根的 `acceptance/board.fleet`，
   内容只是两行注释，看板不读它的内容，只把它当入口）。
2. 新建文件：右键新建 → **Fleet Board**（`contributes.newFiles`，扩展名 `.fleet`）。
3. 打开后编辑器 frame 立刻 `plugin.request('fleet.snapshot')` 拉全量快照，之后靠
   worker 的 `fleet.state` 推送刷新；`agent.status.changed` 域事件防抖 500ms 触发重拉。

出图验收（不抢焦点、后台渲染）：

```bash
orca plugin shot local.fleet-console --editor acceptance/board.fleet --theme dark
orca plugin shot local.fleet-console --editor acceptance/board.fleet --theme light
```

### 数据落在哪

| 内容          | 位置                                                        | 说明                                                                                                                                                |
| ------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 任务库 SQLite | `<ORCA_USER_DATA_PATH>/plugins-data/fleet-console/fleet.db` | 可用环境变量 `FLEET_CONSOLE_DATA_DIR` 覆盖目录（`worker/main.mjs:247-256`）；宿主没给 `ORCA_USER_DATA_PATH` 时退回系统临时目录下的 `fleet-console/` |
| GitHub token  | 插件自有加密 secrets 文件（OS keyring 保护）                | 见 §3，插件侧只读                                                                                                                                   |

worker 被回收或崩溃重启后，调度状态从 SQLite 恢复；`store` 打开失败时 worker 会降级成
内存实现并记 audit（重启丢数据，但看板照常起，`worker/main.mjs:20` 附近的降级路径）。

---

## 3. 首次配置

### 3.1 `github_token`（PR 通道依赖）

评审通过（`approve` 把 `wait_review → done`）之后，插件会尝试把任务分支推到 fork 并向上游开 PR。
这条通道需要 GitHub token，key 固定为 `github_token`，worker 运行时读取
（`worker/main.mjs:459-471`）：

```js
githubTokenProvider: async () => {
  try {
    return await orca.secrets.get('github_token')
  } catch {
    return null
  }
}
```

**安全约束（代码层硬要求，改动前请读 `worker/github/pr.mjs` 文件头）**：

- token 只在内存与子进程 env 里存在，**永不落盘、永不进 SQLite、永不进 `git config`、永不进日志/audit**；
- `git push` 用**位置参数 URL**（不建 remote），凭据走进程级 `GH_TOKEN` + 内联
  credential helper（helper 片段只引用 `$GH_TOKEN`，argv 与磁盘上都没有明文），并先
  `-c credential.helper=` 清空 helper 链、`GIT_TERMINAL_PROMPT=0` 防挂起；
- **push 不跳钩子**（`ec5685d9`）：不加 `--no-verify`，也不加 `--no-gpg-sign`——目标仓库自己的
  `pre-push` 是它的准入门槛，自动化没资格绕过。钩子挡下来时 `git push` 非零退出 →
  `createPullRequest` 抛带 fork/branch 上下文的错误 → `approve` 返回 `prError` 并记 audit，
  状态迁移已完成所以任务不会卡住；
- REST 调用只在 `Authorization` 头里带 token；所有错误消息经 `redact()` 脱敏后才抛出/落库，
  `task-actions` 再兜底把 token 替成 `[redacted]`；
- 无头 CLI 的命令行只放 prompt（非机密），secrets 不经命令行注入。

**怎么写入这个 secret（如实）**：orca 1.4.295 **没有** `orca secrets` 这样的 CLI，也没有面向
插件 secret 的设置界面——`secrets.set/get/delete` 只是宿主 API（`plugin-worker-orca-api.ts` /
frame 侧 `SecretsApi`），落点是 `<userData>/plugins-data/<qualifiedKey>/secrets.json.enc`
（`pluginDataDir` 按 qualified key 建目录；dev 加载的插件 qualifiedKey 就是 `local.fleet-console`，
`plugin-storage-store.ts:16-21` + `plugin-secrets-store.ts:36`）。
本插件目前只实现了**读**，没实现写入口。今天可用的办法：在 worker 里跑一次性
`await orca.secrets.set('github_token', <PAT>)`（例如临时在 `activate` 里加一行，或经
`orca plugin dev` 调试路径注入），设完立刻把那行删掉重载。
**插件内配置入口：没做，也不再排期**（本文此前写成「波次 3 计划补（in-flight）」，是文档跑在实现前面）。
理由：任何入口都得先把 PAT 送进 worker——`orca plugin dev request --data` 会留在 shell history 与
CLI argv，看板输入框会进 frame↔worker 桥的报文（快照与事件是要归档的），没有一条通道能满足
「token 不进日志/audit/落盘」这条硬约束的同时又被我们真正端到端验过；而 F-403 的端到端在本机
根本验不了（hosts 屏蔽 `github.com` / `api.github.com`）。所以按部署步骤处理：**注入一次、用完即删**。
解禁环境里要补这块，先定「token 从哪来、经过哪些可持久化的通道」再写代码。

### 3.2 没有 token 时会怎样

`approve` **照常成功**（状态迁移先完成、不回滚），PR 只是伴生动作：

- 记 intervention `pr.skipped` + audit，返回结果带 `prError`（缺 token 时文案是
  「GitHub token 缺失（githubTokenProvider 未配置或返回空），跳过 PR 创建」）；
- 项目不在 `PR_PROJECT_MAP` 里同样跳过并说明（`worker/host/task-actions.mjs:66-69`，
  目前只映射了 `deeptutor → HKUDS/DeepTutor`，fork `wmym/DeepTutor`，base `dev`）。

### 3.3 可调项

| 键             | 通道                                                 | 默认                                    | 出处                                 |
| -------------- | ---------------------------------------------------- | --------------------------------------- | ------------------------------------ |
| 全局并发上限   | `orca.storage` KV `globalLimit`（JSON 数字）         | 8                                       | `worker/main.mjs:53-55,227-245`      |
| 每项目并发上限 | 接线覆盖 `overrides.projectLimit`（暂无用户可配 UI） | 3                                       | `worker/main.mjs:51`                 |
| 数据目录       | 环境变量 `FLEET_CONSOLE_DATA_DIR`                    | `<userData>/plugins-data/fleet-console` | `worker/main.mjs:247-256`            |
| 分支模板       | 钩子配置 `branchTemplate`（接线覆盖）                | `fleet-agent/agent-<taskId>`            | `worker/hooks/fleet-hooks.mjs:36`    |
| 工具禁用模式   | 钩子配置 `denyPatterns`（接线覆盖）                  | 破坏性 git 三条                         | `worker/hooks/fleet-hooks.mjs:46-52` |

---

## 4. 核心概念

### 4.1 任务状态机（`shared/fleet-core.mjs:27-35`）

主路径：`pending_approval →(approve) queued →(调度器认领) running →(agent done) wait_review →(approve) done`。
迁移表逐条照抄 `TASK_TRANSITIONS`（不在表内的迁移一律抛错）：

```text
pending_approval → queued | failed
queued           → running | pending_approval | failed
running          → wait_review | paused | failed
wait_review      → done | failed | queued
paused           → queued | failed
failed           → queued
done             →（终态，无出边）
```

| 状态               | 中文   | 泳道   | 说明                                                    |
| ------------------ | ------ | ------ | ------------------------------------------------------- |
| `pending_approval` | 待确认 | 需要你 | 新任务默认态，未确认不会被调度（F-102）                 |
| `queued`           | 排队   | 排队   | 已批准，等调度器认领；**不占并发名额**                  |
| `running`          | 运行中 | 运行中 | 已派发（worktree + agent）                              |
| `wait_review`      | 待审   | 待审   | agent 跑完，等人放行/驳回；**占名额**                   |
| `paused`           | 已暂停 | 需要你 | 人工暂停、agent 提问等输入、或超时后等待自动续跑        |
| `failed`           | 失败   | 完成   | 驳回 / 超时收口 / agent 报错 / 派发失败；仍可带答复重跑 |
| `done`             | 完成   | 完成   | 唯一终态（`isTerminal`），不再迁移                      |

要点：

- **没有 `rejected` 状态**。人工驳回是 `failed` + `reason: 'rejected'`（迁移表里
  `pending_approval/queued/wait_review → failed`），看板统一显示「失败」pill。
  任何写「rejected 状态」的文档都是错的。
- 不在迁移表里的迁移必须抛错（`canTransition`）。
- `running → queued` **故意不开**：超时续跑走 `paused → queued`，避免绕过护栏。
- `failed → queued` 是唯一的失败重跑通道（`fleet.action` 里没有「重试」动作，重跑就是把失败任务
  重新入队：`claimNextQueued` 认领后调度器调 **`runner.launch`**，`fleet-scheduler.mjs:388`）。
  **注意语义是「重新派发」而不是「接着跑」**：`launch` 会再走一次 `workspace.create`，
  同名 worktree 会被 orca 加 `-N` 后缀（§5 末），旧的 agent 会话不会复用了同一条命令行。
- 同样地，`resume` / `answer` 也只是把 `paused → queued`，等调度器重新 `launch`
  （`task-actions.mjs` 的动作表里就写着「scheduler 重新 claim/launch」）。
  `runner.resume`（用 `launched` 事件里的 `sessionId` 走 `agent.resume` 续同一会话，
  `orca-runner.mjs:419-443`）**已实现但当前没有任何调用方**：调度器只调 `launch` / `pollEvents`，
  `task-actions` 按设计不直接碰 runner。同理 `runner.cancel`（`orca-runner.mjs:450-457`，
  只做 `terminal.close`，不改任务状态）也没有调用方——
  所以 `pause` 只是把任务标成「已暂停」，**不会终止已经在跑的 agent/终端进程**。
  这两条是波次 3 的接线缺口（§8）。
- `queued → pending_approval` 在迁移表里是允许的，但**当前没有任何动作走它**
  （`grep transitionTask.*'pending_approval'` 在非测试代码里为空）——留着是给「打回重审」这类后续入口。

### 4.2 并发与名额（F-104）

`DEFAULT_SCHEDULER_CONFIG`（`worker/scheduler/fleet-scheduler.mjs:34-41`）：

```js
{ projectLimit: 3, globalLimit: 8, timeoutSec: 1800, autoResumeMax: 1,
  circuitFailureLimit: 3, tickIntervalMs: 5000 }
```

- 占名额的口径是 **`SLOT_STATUSES = ['running', 'wait_review']`**（`shared/fleet-core.mjs:20`）：
  `queued` 不占——否则审批入队一超过限额就会把计数顶满、调度永久饿死（`worker/store/fleet-store.mjs` 文件头有推导过程）。
- `ACTIVE_STATUSES = ['queued','running','wait_review']` 只用于看板「活跃」计数与快照裁剪。
- 看板顶栏的「名额」= `min(globalCap, Σ 项目 limit)`，快照不带 `globalCap` 时退回 Σ 项目 limit
  （`editor/board.tsx` 投影 + `shared/fleet-protocol.mjs:100-102`）。
- 认领锁在 store 的事务里（`claimNextQueued`，WAL + `busy_timeout` 5s + `BEGIN IMMEDIATE`），
  调度器每轮至多领一个任务，自己不额外加锁（F-105）。

### 4.3 超时与自动续跑（F-301）

墙钟超时 `timeoutSec`（任务行优先，缺省 1800s）：

1. 第一次超时且熔断未开：`bumpResumedCount` → 记 `timeout` 事件 → `running → paused` → 立即 `paused → queued`，
   由调度器重新 claim/launch（**自动续跑只一次**，`autoResumeMax: 1`）。
2. 第二次超时（或熔断已开）：`running → failed`，reason `timeout_final`，记事件 + audit。

真机证据：audit 里 `timeout`×2 + `timeout_resume`×2（见 M0 记录第 1/5 项）。

### 4.4 熔断（F-306）

连续自动失败 ≥ 3 次 → 不再自动续跑，转人工：记 intervention `needs_you` + 时间线 `circuit_open` + audit。

- 计入连败的 reason：`timeout_final` / `agent_error` / `launch_failed`（`CIRCUIT_FAILURE_REASONS`）。
- **人工驳回不算**（`reason: 'rejected'`）——那是人工决策点，不是连续失败。
- 计数从落库时间线倒推（`countConsecutiveFailures` 纯函数），重启后一样成立，内存不是唯一真相。

### 4.5 护栏钩子（F-302 / F-304 / F-305）

manifest 声明 + `worker/main.mjs:558-565` 在 `activate` 里注册，事件名是 orca 的闭集成员
（`FLEET_HOOK_EVENTS`，`worker/hooks/fleet-hooks.mjs:25`）：

| hook                      | onError               | 干什么                                                                                   | 边界                                                                                              |
| ------------------------- | --------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `workspace.create.before` | 默认 fail-open        | 把 fleet 任务的 worktree 分支规范成 `fleet-agent/agent-<taskId>`、base 用任务记录的 base | 只动 `kind:'worktree'` 且名字以 `agent-` 开头、并且能对上任务的；**用户自己建 worktree 原样放行** |
| `agent.tool.before`       | `deny`（fail-closed） | ① 拦破坏性 git；② TUI 底座的 turn 上限计数                                               | 只对能对上 running fleet 任务的终端生效                                                           |

禁用模式（`DEFAULT_TOOL_DENY_PATTERNS`，正则 source，`i`）：`git push --force`、`git push -f`、`git reset --hard`；
每条限定在同一命令段内（不跨 `&&` / `||` / `;` / `|` / 换行），不误伤 `--force-with-lease`。
命中即 `{ deny: '…请人工接管终端执行' }`。

turn 上限（F-302）两条路：

- **无头底座**：命令行带 `--max-turns N`（仅当 `maxTurns` 是正数），回合数从 stream-json 的 `result.num_turns` 记账；
- **TUI 底座**：`agent.tool.before` 里对 `store.updateUsage(taskId, { turns: 1 })` 累加，到顶就 deny + 转人工；
  无头 kind 在这条钩子里直接跳过，避免双计。

钩子期限 2000ms，两个处理器都是纯决策 + 只读 store，远低于期限。

### 4.6 幂等与产物

- `idempotencyKey` 在 tasks 表上是 UNIQUE；同 key 重复创建返回已存在任务、零副作用（F-103）。
  编辑器每次打开「新建任务」弹层重新生成一次 key。
- 产物：`diff`（`git diff <base>...HEAD`，按行分页，单页 ≤64KiB、最多 256 页 ≈16MiB，
  超限报错引导去终端看）、`diffStat`（`git diff --shortstat`，进任务卡与抽屉）、`prUrl`。
  base 缺失/非法时**绝不**退化成 `git diff HEAD~1`（`worker/host/git-diff.mjs` 文件头）。
- 驳回：转 `failed`、保留分支与 worktree（F-404）；worktree 自动回收等上游 `workspace.remove`（F-405，暂缓）。
- 拆单（F-106，P2）**目前只有数据面**：schema v3 加了 `depends_on` / `parent_task_id`，
  `claimNextQueued` 只领依赖全部 `done` 的 queued 任务（跳过而非阻塞队首），`setTaskDependencies`
  是事后补边的唯一入口（环检测/自引用/缺失引用同事务校验）。
  `fleet.createTask` 还没有 `dependsOn`/`parentTaskId` 入参、看板也没有拆单 UI —— 请求面与界面在波次 3 补（in-flight）。

### 4.7 事件回流

- TUI 底座：订阅 `agent.status.changed`，`AGENT_EVENT_MAP`（`worker/scheduler/fleet-scheduler.mjs:121-131`）
  把 agent 状态映射成任务迁移：`done/review → wait_review`、`working/running → running`、
  `waiting/needs_input → paused`、`error/failed → failed`；非法迁移忽略，由 observer 轮询校正兜底。
  observer 每 10s 用 `workspace.list{includeStatus}` 校正一次。
- `sessionId`（host API 1.8）由 `forwardAgentEvent` 追加进任务时间线最近一条 `launched` 事件，
  `runner.resume` 读它做答复续跑（F-206，波次 2 补的缺口）。
- 无头底座：`terminal.read` 轮询（无游标，每次最多 800 行纯文本）→ `parseHeadlessTerminalLines`
  防御式解析 JSONL（容忍折行/截断/噪声、按键去重）→ 写时间线、记 usage、迁状态。

---

## 5. 两种底座：TUI 与无头 CLI

`agentKind` 白名单 `CREATE_AGENT_KINDS = ['qoder', 'qoder-cli', 'claude-code', 'qoder-cn']`
（`worker/host/task-actions.mjs:43`），默认 `qoder`。编辑器弹层标签见 `editor/board.tsx:90-95`：

| 选项值        | 弹层显示      | 底座             | 派发路径                                                                                                                  |
| ------------- | ------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `qoder`       | QoderCli      | A：orca 原生 TUI | `workspace.create{agent,prompt,open:false}`                                                                               |
| `qoder-cn`    | QoderCli CN   | A：orca 原生 TUI | 同上（orca 目录原生成员 `qoderclicn`）                                                                                    |
| `claude-code` | Claude Code   | A：orca 原生 TUI | 别名映射成 orca 的 `claude`（`orca-runner.mjs` 文件头）                                                                   |
| `qoder-cli`   | QoderCli 无头 | B：无头 CLI      | `workspace.create{setup:'skip',open:false}`（不带 agent/prompt，只建 worktree）→ `terminal.create{command}` 跑 `qodercli` |

> **要无头就必须显式传 `agentKind:'qoder-cli'`**：缺省值是 `qoder`（底座 A，TUI）。用缺省 kind 建的「无头任务」
> 实际走 TUI 派发，`pollEvents` 按设计不轮询它，时间线不会有 `headless_output` / `headless_result`
> （但会有 `tool_call`：TUI 的工具调用由 `agent.tool.before` 钩子入账，见「事件」一节），
> 收口只能等宿主 `agent.status.changed` 的 `done`——交互式 pane 不自收口，任务会一直占名额直到超时护栏
> （真机 T-22/T-23 就是这么挂的，归档见 `docs/regression-archive.md` §2.16）。对照正例 T-24：
> `agentKind:'qoder-cli'` + 不传 base，30 秒内 `headless_result{isError:false,turns:3}` → `wait_review`
> 并自动写出 `change_summary`。

底座 B 的细节（`worker/host/orca-runner.mjs:48-120`）：

- 命令行组装：`qodercli --print --output-format stream-json --permission-mode <mode>[ --max-turns N] "<prompt>"`
  （`HEADLESS_PRINT_FLAGS` + `headlessPermissionFlags` + `buildHeadlessCommand`）；prompt 里的换行折成空格，双引号最小转义。
- **权限模式是真缺口，不是测试噪声**（2026-12-08 真机取证）：无头 run 没有审批通道，默认档下
  `Write` / `Bash` 一律「自动拒绝」，于是 M2「各自分支有提交」永远过不了。本机
  `%USERPROFILE%\.qoder\bin\qodercli\qodercli.exe`（1.1.107）`--help` 给出真实候选
  `--permission-mode <default|plan|auto|bypass_permissions|accept_edits|dont_ask>`。逐档实测：
  `accept_edits` 只放开改文件（`Bash(git commit)` 仍被拒），`dont_ask` 是「拒不问」，
  所以默认取 `bypass_permissions`；按任务传 `permissionMode` 可降档，值走白名单校验（要进 shell 命令行）。
- 隔离与底座 A 一致：仍然建 worktree + 分支，走同一套护栏钩子与状态机。
- 返回形状与底座 A 同构（`runId = workspaceId`、`paneKey = terminalId`），
  `sessionId` 恒 `null`——无头会话 id 要等 terminal JSONL 里出现 `session_id` 才有。
- **`--print` / `--output-format stream-json` 这组旗标在 orca 仓库内没有直接证据**，是从 claude
  的 `--print` 与 grok 的 `--max-turns/--output-format` 旁证推出来的（`orca-runner.mjs:58-66` 写明了）。
  真机旗标若不同，只需改 `HEADLESS_PRINT_FLAGS` 与 `buildHeadlessCommand`。
- 事件回流靠 `terminal.read` 轮询，没有游标；解析纯函数有单测，live 轮询路径 2026-12-08 真机验过：
  无头任务 T-3/T-4 落出 `headless_output`（文本）与 `headless_result`（`isError:false, turns:1,
  sessionId`），调度器据此把 `running` 推到 `wait_review`（`reason: agent_done`）。
  真实旗标 `--print --output-format stream-json` 与推断一致（本机 qodercli 直接吐出流式 JSON）。

底座 A 的已知差异：`workspace.create` 只返回 `{workspaceId, terminalId?}`，不带 path/branch，
所以 launch 之后要用 `workspace.list` 按 id 回查真实 branch / worktree 名 / worktree 绝对路径再落库；
同名 worktree 会被 orca 加 `-N` 后缀，超时续跑会再次 launch——每次都要回查，不能假设 name = 传入值。

---

## 6. 请求面一览（`shared/fleet-protocol.mjs`）

frame → worker 用 `plugin.request(name, input)`（单条入 ≤64KiB / 出 ≤1MiB / 120s 超时）；
worker → frame 用 `orca.panels.post('fleet.state', snapshot)`（单条 ≤256KiB，限速 200 条/10s）。

| 请求               | 入参                                                                                                   | 出参                                               | 说明                                                                                                                                                                                                                            |
| ------------------ | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fleet.snapshot`   | `{}`                                                                                                   | `FleetSnapshot`                                    | 全量快照：`revision`、`tasks[]`、`projects[]`、可选 `globalCap`                                                                                                                                                                 |
| `fleet.createTask` | `{ title, prompt, projectId, agentKind?, base?, timeoutSec?, maxTurns?, budgetUsd?, idempotencyKey? }` | `{ taskId }`                                       | title 1..200 字符、prompt 非空、projectId 必须在当前快照项目集合里；初始态 `pending_approval`                                                                                                                                   |
| `fleet.action`     | `{ action, taskId, payload? }`                                                                         | `{ ok: true, prUrl?, prNumber?, prError? }`        | action ∈ `approve / reject / inject / answer / pause / resume / focus / markSeen`                                                                                                                                               |
| `fleet.diff`       | `{ taskId, page? }`                                                                                    | `{ pages, page, lines, patch? }` 或 `{ …, error }` | 页码从 1 起，越界夹回；空 diff → `pages=1, lines=0, patch=''`                                                                                                                                                                   |
| `fleet.why`        | `{ taskId, runId? }`                                                                                   | `{ taskId, chain[] }`                              | 决策链新→旧 ≤100 条，`source ∈ event/audit/intervention`；`runId` 把时间线收窄到该 run 的事件（F-601），audit 行无 run 归属仍按任务全量                                                                                         |
| `fleet.command`    | `{ command, args? }`                                                                                   | `{ ok, command, message?, path? }`                 | 复用 `worker/surface/commands.mjs` 那批 handler（`fleet.openBoard / newTask / cleanup / showRunning / showAttention`）。开这条是因为 `editor.open`、`commands.run`、`statusBar.update` 都是 worker-only host call，frame 调不到 |

`fleet.action` 的语义表（`worker/host/task-actions.mjs:16-27`，同一 action 在两个关口含义不同）：

| action     | 前置状态                           | 效果                                                                                                                                                                 |
| ---------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `approve`  | `pending_approval`                 | → `queued`（批准派发，下个 tick 自动派发）                                                                                                                           |
| `approve`  | `wait_review`                      | → `done`（评审通过）+ 尝试 fork+PR（失败只记 `prError`，不回滚）                                                                                                     |
| `reject`   | `pending_approval` / `wait_review` | → `failed`，note 落 detail/intervention/audit，保留分支                                                                                                              |
| `pause`    | `running`                          | → `paused`（其他状态报清晰错误）                                                                                                                                     |
| `resume`   | `paused`                           | → `queued`（重新 claim/launch）                                                                                                                                      |
| `answer`   | `paused`                           | 先 `terminal.sendText` 注入答复，再 → `queued`（F-206）                                                                                                              |
| `inject`   | 有 `launched` 记录                 | 状态不变，`terminal.sendText` 注入文本（≤4096 字符）。宿主只让向**活动 worktree** 的终端送字，所以桥层先 `terminal.focus`，撞门时等 500ms 重试一次（真机 T-31/T-34） |
| `focus`    | 非 `pending_approval`              | 视图动作：`terminal.focus` 聚焦任务终端（F-503）                                                                                                                     |
| `markSeen` | 任意                               | 清 observer 的 unseen 内存标记，状态不变                                                                                                                             |

---

## 7. 界面现状（哪些能用、哪些还是占位）

| 面              | 状态      | 说明                                                                                                                                                                                                          |
| --------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 主区看板        | 可用      | 5 条泳道（需要你/运行中/待审/排队/完成）、并发条、lane 过滤 chips（多选）、标题/分支/worktree 搜索、卡片按状态挂快捷动作、详情抽屉（事件流 / diff 分页 / 为什么 / 回收 / 聚焦终端 / 通过·驳回）、新建任务弹层 |
| 详情抽屉        | 可用      | 打开即拉 `fleet.diff` 第 1 页与 `fleet.why`；`done/failed` 额外拉回收提示（`fleet.command` → `fleet.cleanup`，文案 + worktree 绝对路径 + 复制按钮）；`unseen` 任务上报 `markSeen`（失败静默）                 |
| 右栏迷你面板    | 可用      | `src/panel-mini.tsx` 走 `mini-projection.mjs` 真数据：并发名额、需你/待审计数、任务行、待回收提示（F-504）                                                                                                    |
| 状态栏项        | 可用      | manifest 声明 + worker `statusBar.update` 实时刷新（`运行中 n / 名额 m`、告警条）；点击走 `fleet.openBoard`（F-505）                                                                                          |
| 通知 / 命令面板 | 可用      | `notifications.show`（needs_you / 待审 / 失败三类去重）+ `orca.commands.register` 注册 manifest 那 5 条命令（F-506/F-507）                                                                                    |
| 主题            | 跟随 orca | 全部颜色走 `--orca-*` CSS 变量 + 模拟稿 RGB 回退；明暗双主题有截图证据                                                                                                                                        |

看板不读 `.fleet` 文件内容——它只是入口。文档 ack（`orca.document.get()`）在 mount 时调一次，
否则 `orca plugin shot --editor` 会报 "never asked for its document"。

---

## 8. 已知限制与文档差异（如实）

**未验证 / 未做**

1. **WSL / SSH 多宿主未测**（WP4.2）。用户 2026-12-08 拍板：先完整做完 Windows 本机，暂不测其他宿主。
   本机 WSL Ubuntu-24.04（WSL1）有 git 2.43.0、无 node/qodercli。
2. **上游增量 PR 未提**（WP4.3），但**五项代码增量已备好并单独审过一遍**：分支
   `fleet-wp43-upstream`（上游 orca 检出，基线 `9cb636c4`）上 `d59434e7` workspace.create 返回
   path+branch、`abdddcec` terminal.read 游标、`4914227e` workspace.remove、`4a92c649`
   terminal.create env、`53706793` + `0c73d225` agent.usage 设计注记——13 文件 +696 行，
   新增 18 例测试本机跑通，`generate:plugin-schemas` 重生成零差异、`tc:node` 与 lint 干净。
   **提 PR 前必须由上游定的两点**：① `PLUGIN_HOST_API_1_11_SINCE = '1.4.261'` 只是按
   `259 → 260` 递增规律填的占位发版号（本机装的 orca 已经 1.4.295，这个号多半已被占用）；
   ② 文档表格没有给 result 字段标版本的机制（`path`/`branch` 何时起有），要么沿用注释、
   要么向上游要 `resultSince`。此外 `workspace.remove` 在 `removed:false` 且非 removing
   （checkout 必须保留）时即丢弃所有权登记、不给重试，是设计选择，PR 描述里要挑明。
   通道本身卡在网络：本机 hosts 屏蔽 `github.com` 与 `api.github.com`（只剩 `codeload`）——
   **这是用户自己的网络控制，不改 hosts、不用 `--resolve` 绕**。2026-12-08 13:20 复测确认
   （两条 `curl` 的 `remote_ip` 都是 `127.0.0.1`；`gh` 未安装；`D:/project/orca` 这个 origin 没有任何 remote）。
   **怎么落地见 `docs/upstream-pr-handoff.md`**：逐提交落点、已验证的离线 bundle、PR 拆分建议、
   模板字段（base `main`、外部贡献者必须 `Fixes #`、Visual Proof 用本插件的真机素材）与提交前的 gate。
3. **无头底座真实旗标已实机验证**（2026-12-08，T-3/T-4）：`qodercli --print --output-format
   stream-json "<prompt>"` 在本机可用，事件回流（`headless_output` / `headless_result`）与状态推进
   都真机跑通。`--max-turns` 在无头侧的拦截也已实测（2026-12-08 T-6/T-7）：`turns` 正好等于上限、
   `isError:true`、收口 `agent_error`，详见 `docs/regression-archive.md` §2.7。
   **权限模式（M2 的关键，2026-12-08 波 E 补）**：光有 `--print` 的无头 run 没有审批通道，agent 会
   原话拒绝写文件（「this call requires approval, but this session has no approval surface」），于是
   M2「各自分支有提交」按旧实现不可能达成。qodercli 1.1.107 六档实测：`accept_edits` 只放行写文件、
   `git commit` 仍被拒（不够），`dont_ask` 语义是 deny，故默认 `bypass_permissions`
   （`worker/host/orca-runner.mjs:101`），按任务传 `permissionMode` 且走白名单（值要拼进交给宿主 shell
   的一行命令，白名单是注入面而不是洁癖）。真机回执：T-18 `4dc9557c`、T-19 `b303aece`，作者
   `fleet-agent <fleet@local>`，分支 `fleet-agent/agent-T-<id>`（archive §2.13）。
   **两条与之相邻的口径**：① folder 型项目（`workspace.list` 的 `kind:'folder'`）在 `fleet.createTask`
   创建期即被拒——宿主对这类项目回 `folder projects have no worktrees`，旧行为是任务照样入队、派发时
   变 `launch_failed` 并计入熔断（真机 T-17）；判据保守：该项目全部行都是 folder 才拒，探测失败放行。
   ② `tasks.base` 决定 `fleet.diff` 与 `change_summary` 能否出数（「不猜基线」是硬规则）：调用方没给
   base 时，取 `workspace.create` 之后、`terminal.create` 之前读到的 worktree `head` 作为 fork 点观测值
   落库，`launched` payload 以 `baseSource` 区分 `explicit` 与 `head-at-create`。注意宿主 `workspace.list` 的行
   **本来没有 `head` 列**（真机 T-21 证实回查空转），所以缺 `head` 时走 `readForkHead` = `git rev-parse --verify HEAD`
   （第 5 个直连点，同受本项闸门约束；真机 T-22 不给 base 即拿到 `baseSource:'head-at-create'`，见 archive §2.15）。
4. **展示面已落地，剩两项未专项复测**：`fleet.openBoard / newTask / cleanup / showRunning /
   showAttention` 都有 handler（`worker/surface/commands.mjs`），`orca.commands.register` /
   `notifications.show` / `editor.open` / `statusBar.update` 已在 worker 接上并真机 dev load 通过；
   `newFiles` 与 `orca plugin shot --act` 各剩一次人工 UI 动作——前者是纯 manifest 声明（插件侧无
   handler，看板不读 `.fleet` 内容），宿主官方校验器 `validate:plugin` 已通过并把它解析成
   「Fleet Board / `.fleet`」条目（§2.9），后者卡在窗口状态（§2.3）；空闲回收专项已按「运行中被停」
   真机验过（§2.8：重启后不重复 `launch`、按同一 run 收口），只剩「空闲满 5 分钟」这个触发时点的
   掐表记录（§2.10）。
5. **`interventions` 表没有读通道**（F-406 这轮只补了 audit 侧）：人工动作由
   `recordSideEffects` 同时写 intervention + audit，`fleet.why` 读到的是 audit 那条
   （`listAudits({ taskId, limit })`：最新优先、SQL 侧按 `detail.taskId` 过滤、默认 200 上限 1000）。
   两条记录字段名不完全一致，真要「按 intervention 原始形状导出」还得再加读方法。
   另一处后端差异：内存兜底 store 的 `recordIntervention` 会额外落 `intervention` 事件，
   SQLite 版不会——所以同一个 approve 在两条后端的链上 `source` 分别是
   `intervention` / `audit`。真机 T-1 链 15 条（7 audit + 8 event），`launch` /
   `timeout_resume` / `timeout_final` / `task.approved` / `pr.skipped` 都可见。
6. **PR 通道只映射了一个项目**（`PR_PROJECT_MAP` 里只有 `deeptutor`），其余项目 approve 后 `pr.skipped`。
   查键口径：先按 `projectId`（小写）直查，再回落到 observer 快照里的**项目名**——真机 projectId 是
   宿主 UUID，只按 id 查会永远 miss（2026-12-08 真机 approve 实测出来的缺陷，已修并有回归测试）。
7. **回收提示看不到「历史」worktree**：`worktreeName/branch/worktreePath` 是波次 1 才落库的字段，
   之前的任务行这三列全空，`recycleHint` 拼不出线索就返回 null——目录真在磁盘上，但看板只能靠
   `fleet.showRunning`/orca 侧栏发现。新派发的任务不受影响（真机 T-3/T-4 验证过绝对路径提示）。
8. **成本护栏只记账不拦截**（F-303 决议）：turns/tokens 落 run/usage，不做实时成本熔断；
   硬拦截靠超时与 turn 上限。`budgetUsd` 字段能存但没有执行者，也**没有单价表**——所以
   「成本」口径只有 turns/tokens，没有 USD。TUI 侧 token 靠
   `agent.listSessions`（capability `history:read`，manifest 已声明）差分入账，宿主不支持时记一次
   `usage.tui_unavailable` 审计后跳过。run 级记账从 v4 起自动落（见「存储 schema」）：真机 T-5
   （qoder-cli 无头）跑完 → `runs` 一行 `status=wait_review` / `exit_reason=agent_done` /
   `turns=1`、`tokens=NULL`（无头 result 没带 token 就是未知），approve 到 `done` 后不再补行。
   收口之后才回流的用量（TUI 常见）不会追记到已收口的 run，总账仍以 `tasks.turns_total` /
   `tokens_total` 为准。

**文档与实现的差异（以实现为准）**

| 出处                                     | 说法                                                                       | 实现                                                                                                                  | 结论                                                                      |
| ---------------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| PRD F-201 / 波次任务书                   | 分支 `agent/<task_id>`；状态含 `rejected`                                  | 分支 `fleet-agent/agent-<taskId>`（`fleet-hooks.mjs:36`，PR 通道硬编码同一模板）；驳回是 `failed` + reason `rejected` | 以实现为准，PRD §8.1 已记录口径                                           |
| `worker/host/orca-runner.mjs:48-52` 注释 | 「创建侧白名单 `CREATE_AGENT_KINDS` 未扩，编辑器入口还没放行 `qoder-cli`」 | `task-actions.mjs:43` 已含 `qoder-cli`，`editor/board.tsx:93` 已给「QoderCli 无头」选项                               | **该注释过时**（波次 2 整合时扩了白名单，没回改 runner 文件头），功能可用 |
| 设计稿                                   | `document.session()`                                                       | 实际用 `orca.document.get()`                                                                                          | 够用，M0 记录第 8 项                                                      |
| 波次任务书                               | 「orca secrets 里设 `github_token`」                                       | 无 `orca secrets` CLI / 无 UI，只有宿主 API `secrets.set`，插件当前只读                                               | 见 §3.1 的实操办法                                                        |
| M0 记录第 4 项                           | `runner.resume` 必抛（sessionId 从未捕获）                                 | 波次 2 起 `forwardAgentEvent` 把 `sessionId` 并进 `launched` 事件                                                     | 缺口已修，M0 记录保留原文并注明由波次 2 收口                              |

---

## 9. 二次开发要点

1. **契约三处同步**：改 `shared/fleet-core.mjs` / `fleet-protocol.mjs` / `fleet-store-contract.mjs`
   必须同步 worker、editor、测试（三个文件头都写了这条纪律）。scheduler/observer 只依赖 store **契约**
   的方法集合，测试注入内存 fake，不 import store 实现。
2. **editor frame 的硬约束**（`editor/board.tsx:1-48` 是真机报错换来的，别回退）：
   - 零 bare import、零 JSX：插件没有打包器，只有 `orca` 与相对路径可 import，而 editor frame 的宿主页
     **没有 import map**，连 `from 'orca'` 都会挂 → API 全走全局 `window.orca`；任何 JSX 会生成
     `import {jsx} from 'orca/jsx-runtime'` 同样无法解析。
   - DOM 一律 `createElement` + `textContent`，worker 来的字段（title/branch 等）不做 `innerHTML`（防注入）。
   - frame 订阅返回的是 Disposable **对象**，`dispose` 兼容对象/函数两种形状。
   - mount 必须调一次 `orca.document.get()`。
3. **跑测试**（20 文件 / 520 测试，node 环境，`orca` 模块 alias 到 `testing/orca-stub.tsx`）：

   ```bash
   cd plugins/fleet-console && pnpm exec vitest run
   pnpm exec vitest run worker/scheduler/fleet-scheduler.test.mjs   # 只跑碰到的那块
   ```

   逐套件计数与证据清单归档在 [docs/regression-archive.md](./docs/regression-archive.md)。

4. **类型口径**：worker/hooks/github 通道是 `.mjs` + JSDoc（`checkJs` 未开），editor 面是 `.tsx`。
   `orca plugin types <dir>` 生成 `.orca/types/` 里的宿主 typings（该目录被 dev 加载忽略）。
   `pnpm exec tsc -p .orca/types/tsconfig.json --noEmit` 只校验 typings 本身（0 错）；
   把 `editor/board.tsx` 单独放进 strict 项目会剩 2 条 `TS7016`（`.mjs` 无声明文件，属预期——
   orca 运行时用 sucrase 转译，不做类型检查）。别把这两种口径混着报。
5. **视觉回归**：`acceptance/` 是真机 `orca plugin shot` 出图；
   `acceptance/audit-harness/` 是独立 DOM 审计 harness（把 `board.tsx` 打包成 `board.bundle.js`，
   在 headless Edge 里按 `?state=board|drawer|modal|empty&theme=dark|light` 出多视口图，
   `node acceptance/audit-harness/shoot.mjs` 重跑）。设计口径见 `mockups/fleet-board.html`。
6. **存储 schema**：`SCHEMA_VERSION = 4`，迁移幂等且在 `BEGIN IMMEDIATE` 事务里重读版本；
   表：`tasks` / `runs` / `events` / `interventions` / `audit`（append-only，无更新删除路径）/ `kv` /
   `_fleet_migrations`。加列走 `MIGRATIONS`，别原地改 v1 的 SQL。
   `runs` 从 v4 起由状态迁移自动开闭（`fleet-store.mjs` 的 `openRunRow` / `closeRunRow`）：任务进
   `running`（认领或迁移）开一行并记下当时的累计用量做基线，离开 `running` 收一行——`exit_reason`
   取迁移 reason，`turns` / `tokens` 写本轮差值（用量未知就留 NULL，不拿 0 冒充）。同一任务最多一行
   未收口；`startRun` / `finishRun` 仍是显式扩展 API，`listRuns(taskId)` 读派发记录。
   `audit` 从 F-406 起有读通道 `listAudits({ taskId, limit })`（只读，仍无更新/删除路径）。
