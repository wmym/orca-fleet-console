# F-735 empty_spin 判死前先看一眼转录有没有在长，并把证据落到库里

立项人：评审侧（Qoder Desktop 主会话）。日期：2026-12-13。
行号以你签出的 base 现读为准；本文数字是评审侧在 `b87ae21a` 上实测的。对不上以现读为准，
并在报告里点名差异——**不许照我的行号盲改**。

## 1. 起因（真机误杀 + 事后无从归因，两个问题都要修）

T-180（F-730 那单的第 3 次续跑链）在 **11:47:56** 被 `empty_spin` 判死。我起初在台账 §28 写了「成因判不了」，
随后**自己把它推翻了**（§29）：qodercli 的转录 `~/.qoder/projects/<projectKey>/<sessionId>.jsonl` 还在，
读出来是**助手在连续干活**的形状——也就是说**进程活着，判死是误杀**。误杀之后：终端被关、提示词文件被删、
任务落 failed，我手里再没有任何结构化证据能还原「当时到底有没有在跑」，只能靠转录恰好没被删。

现读机制（`b87ae21a`）：

| 位置 | 内容 |
| --- | --- |
| `worker/host/orca-runner.mjs:1502` | `export const EMPTY_SPIN_TICK_THRESHOLD = 6`（≈30s） |
| `worker/host/orca-runner.mjs:2457-2492` | `pollEmptySpins()`：四条件同时成立才报判死候选 |
| 同上 `:2468` | 静默计数存内存表 `silenceByTask`（跨 tick） |
| 同上 `:2479-2481` | 若 hook 通道送过 agent 事件（`DISPATCH_AGENT_EVENT_KINDS`）⇒ 计数清零、本轮不判 |
| `worker/scheduler/fleet-scheduler.mjs:1129-1137` | 判死落地时写 `appendAudit('empty_spin', {taskId, projectId, paneKey, quietTicks, tickThreshold, launchedAt, reason})` |
| 同上 `:1123` | 状态迁移的 transition detail 写 `{paneKey, quietTicks, tickThreshold, basis}` |

两条看不见 ≠ 没在跑。`pollEmptySpins` 的两个活体信号都依赖 **`launched` 事件里的 `payload.paneKey` 能定位到
CLI 真正在写的那个面板**（现读 `:2474-2475`：paneKey 取不到就 `continue`，取到了但指错面板就永远读不到新内容）。
T-180 恰好落在这个缝里。**这单不主张「paneKey 错位」是已证成因**——我 §29 只证到「转录证明它在干活」，
paneKey 与实际面板的关系我没验完；你如果顺手验出来结论，写进报告，没验完就照实写判不了。

## 2. 规格 A：判死之前加第三类活体信号（只否决，不放行）

CLI 转录是**宿主自己写的、与面板无关**的事实源，它每落一条消息就变大。用它可以独立于 paneKey 判断
「这一轮到底有没有在往前跑」。

### 2.1 为什么不能直接套 `probeHeadlessTranscript`

现读 `orca-runner.mjs:1662` 的 `probeHeadlessTranscript({fs, homeDir, worktreePath, sessionId})` 要 **sessionId**，
而**首轮 launch 根本没有会话 id**（`:159` 注释自己写明「空值返回 `''`（首轮 launch 没有会话）」；会话 id 是
`headless_result` 落库时才带回来的）。`pollEmptySpins` 面对的正是「还没有 result」的任务，所以现成的那个探针
在这条路上**用不了**——别为了用上它去改 `:1662` 的签名，那会牵动 D86 的续跑核验与它的既有用例
（评审侧按用例名 grep `转录|transcript` 数到 **5 条**在 `orca-runner.test.mjs`，这个数可能漏掉名字里没带这两个词的，
以你现读为准）。

### 2.2 要新写的是「目录级」探针

复用 `headlessProjectKey` / `headlessTranscriptLayout`（现读 `:1631-1636`）算出
`~/.qoder/projects/<projectKey>/`，在该目录里取**最新 mtime 的 `*.jsonl`**，返回三态 + 计数：
`{ status: 'growing' | 'quiet' | 'absent' | 'unverifiable', path, bytes, mtimeMs, reason }`。

硬性纪律（每条都有理由，别自作主张放宽）：

1. **只 `stat`，绝不读文件内容**。转录正文里有用户口令、私有仓库路径、模型原文；这个探针的职责是「有没有在长」，
   一个字节数和一个 mtime 就够了。边界清单见现读 `:1638` 上方「与 D37 的边界」。
2. **不穿符号链接 / junction**：目录里若出现 reparse 型条目，`lstat` 判掉就跳过，**绝不 realpath 之后继续往里走**。
   这是评审侧今天刚立的工作树纪律，起因是一次差点穿进链接目标的递归删除。
3. `readdir` / `stat` 抛错一律 `unverifiable`，不抛穿调度循环。
4. 探针要能被注入假 `fs` 单测（照 `:1662` 的注入形状），并且假 fs 需要区分路径——`headlessTranscriptLayout`
   那条链是**三次 stat**（projects 根 → projectKey 目录 → 文件），你新写的探针至少要 stat 目录 + 候选文件。

### 2.3 接入点与口径（这段是全部风险所在，照字面做）

- 只有当探针给出 **`growing`（自上一 tick 字节数增加）** 时，才**否决**本轮判死，并按现读 `:2480` 的同一形状
  把该任务静默计数清零。跨 tick 记上一次 bytes 就搭现成的 `silenceByTask`（`:2468`），别新开一份没人清理的内存态。
  **worker 重启即失忆是可接受的**，但要在注释里写明失忆后果：重启后第一个 tick 无从比较 ⇒ 不否决 ⇒ 维持原判据。
- 探针 `quiet` / `absent` / `unverifiable` ⇒ **完全不影响原判据**，该判死还判死。
  理由写在现读 `:2453`：「误杀真在跑的派发比晚收口一个尸体更糟」——但反过来，**把一个误杀换成永不收口同样是事故**。
  所以这道闸只做「有正向证据时救一把」，绝不做「探针不配合就不敢收口」。
- 不许动 `EMPTY_SPIN_TICK_THRESHOLD` 的取值，不许改 §1 表里 `:1129` 之外的处置口径（迁 failed、needs_you、
  关终端、删提示词文件、不进 `CIRCUIT_FAILURE_REASONS`），不许碰 `terminal_gone` 那条判据。

## 3. 规格 B：把归因证据落到库里（这半比 A 便宜，且必须做）

现读 `fleet-scheduler.mjs:1129-1137` 的 detail 只有 paneKey / ticks / launchedAt。补上：

- 探针结果四格：`transcriptStatus`、`transcriptBytes`、`transcriptMtimeMs`、`transcriptPath`；
- 以及被否决时的计数（`vetoedCount` 之类，名字你定，但要在报告里给出最终字段清单）。

字段值一律**探针取到什么写什么**，取不到就 `null`，不许用 0 冒充「没有转录」。
迁移 detail（现读 `:1123`）与 audit 用同一组值，别写两套口径。

## 4. 需要你在现读时核实并回报的两件事（不许猜）

1. `store.listTasks({status:'running'})` 回来的行里**有没有工作树路径**（`worktreePath` / `worktree_path` 的
   camelCase 投影？），以及探针需要的 `homeDir` 从哪取最干净。给出你实际读到的字段名清单——
   F-733 就是这么把「`launched.runId` 到底存不存在」验掉的，我要同样质量的证据。
2. `DISPATCH_AGENT_EVENT_KINDS` 现在包含哪些 kind（现读引用处），以及为什么 `tool_call` 在内而 T-180 没命中它。
   查不到就写「判不了」，别编。

## 5. 取证要求

1. 既有用例零改动；若某条既有 empty_spin 用例必须扩字段，点名是哪条、为什么。
2. 新增用例至少：①`growing` 否决判死且清零；②`unverifiable` 不否决（判死照旧）；③`stat` 抛错不抛穿；
   ④audit detail 带上探针四格、取不到时为 `null` 而非 0；⑤不穿 reparse 条目（假 fs 给一个 symlink 目录项，
   断言它对那个条目**没有**发起 stat 之外的 IO）。
3. **反向取证**：把 §2.3 的否决分支摘掉 ⇒ ①必须红；把 §3 的字段删掉 ⇒ ④必须红。给原始 vitest 输出与退出码，
   最后 `git hash-object` 对 `HEAD:<path>` 证明还原干净。
4. 门禁：`plugins/fleet-console` 下全量 `node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run` 绿
   （合并后基线 **60 files / 2238 tests**）；oxlint 在**仓库根**跑
   `node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console`。
   退出码只看命令本身，禁止 `| tail` 接 `$?`。
5. 顺手记一次你自己的工具坑：如果 `oxfmt --check` 在工作树里报红，先分清是 CRLF 还是内容——
   `core.autocrlf=true` 签出让插件目录**所有** `.mjs` 都报，跟你的改动无关（评审侧今天就是这么误判了一次，
   后来把同一份内容以 LF 落盘复测才看清）。**别用 `$(...)` 塞在 `echo` 里去读 `$?`**，命令替换会把 `$?` 洗成 0。

## 6. 额度（评审侧预授权，按实测收）

现读 `b87ae21a`：

| 文件 | 实测 / 额度 | 预授 |
| --- | --- | --- |
| `worker/host/orca-runner.mjs` | 2693 / 2750 | 2750 → **2850** |
| `worker/host/orca-runner.test.mjs` | 3973 / 4000 | 4000 → **4150** |
| `worker/scheduler/fleet-scheduler.mjs` | 2074 / 2100 | 2100 → **2150** |
| `worker/scheduler/fleet-scheduler.test.mjs` | 4274 / 4300 | 4300 → **4350** |

只准动这四格；额度表别重排。实测省下来就写实测值，别留着旧额度当纪念碑。

## 7. 硬禁令

不许写主仓 `D:/project/orca-fleet-console/node_modules`；不许在插件目录跑 `pnpm install` / `pnpm exec` /
`pnpm run` / `check:changed` / `tc:web`；临时脚本写到仓库外；分段提交、无 `git add -A`、无 `--no-verify`、
不 push、不开 PR、不 force。判不了就写判不了。
