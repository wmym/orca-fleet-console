# fleet-console 终端泄漏只读诊断报告

> 性质：**只读诊断**（未改任何既有代码、未修 bug）。结论均已尽量用「可复核的命令 + 输出片段」或「file:line」坐实，并按 **【实测】【代码推断】【未验证】** 标注证据强度。
> 诊断时间：2026-12-09；被测宿主：`orca --version` → `1.4.295`；DB：`C:/Users/Admin/AppData/Roaming/orca/plugins-data/fleet-console/fleet.db`（含 `-wal`/`-shm`，以只读副本分析）。

---

## 0. 结论先行（TL;DR）

1. **一个 fleet 任务在两类底座下产生的终端数量与归属不同：**
   - **TUI 底座（`agentKind ∈ {qoder, qoder-cn, claude-code}`）**：`workspace.create { agent, prompt }` 走宿主 `agent.launch`，在新建 worktree 里起 **1 个 agent 终端**（标题形如 `◇ Qoder CLI` / `✦ Qoder CLI`）。这是插件经 `workspace.create` 拿回 `terminalId` 并记进时间线 `launched` 的那**唯一一个**终端。**【实测 + 代码：`orca-runner.mjs:794-808`，`plugin-host-workspace-create-bindings.ts:118-140`】**
   - **无头底座（`agentKind = qoder-cli`）**：`workspace.create { setup:'skip', open:false, 无 agent }` **只建 worktree、不建终端**；随后插件 `terminal.create { title:'fleet T-x', command }` 建 **1 个 fleet 终端**（记进 `launched`）。**【实测 + 代码：`orca-runner.mjs:503-536`，`plugin-host-workspace-create-bindings.ts:108-115`，`plugin-workspace-method-bindings.ts:112-128`】**

2. **宿主对每个「无 agent 的 worktree」额外补了一个「托管主终端」（裸 PowerShell）**，插件既没创建它、也不记录它、更关不掉它（见 §Q2/Q5）。这就是用户看到的、与 `fleet T-x` **成对**的那一个终端的真正来源——它的初始 tab 标题是 worktree 显示名（`agent-T-x`），PowerShell 起来后被程序标题覆盖成 `管理员: …powershell.exe`；worktree 被删后（孤儿终端）标题退回 `agent-T-x`。所以「`agent-T-x` 与 `fleet T-x` 成对」里的 `agent-T-x` **不是** fleet 建的，是**宿主为 worktree 建的主终端**。**【实测 + 代码：`runtime-worktree-terminal-provisioning.ts:229-238`，`worktree-first-surface.ts:2-14`】**

3. **关闭现状：插件只在 `pause` 与 `cancel` 时关闭「最后一条 `launched` 事件里的那一个 paneKey」，其它一切收口路径都不关终端。** 全仓 `terminal.close` 只有两处调用点，且都只挂在 pause/cancel 上。`done`（approve 的 wait_review→done）、`reject`、无头自然完成（`wait_review`/`failed`）、超时收口、F-405 worktree 回收**都不关闭任何终端**。**【实测 + 代码：`orca-runner.mjs:912-918`，`task-actions.mjs:923-936,946-981,993-1038`；grep 全仓见 §2.3】**

4. **泄漏结构是「两者都有」，不是二选一：**
   - **每（无头）worktree 固定多 1 个**：宿主补的裸主终端从创建起就没人关 → 每个无头 worktree 恒定残留 1 个宿主 shell。**【实测】** 42 个无头 worktree（distinct runId）→ 实测仍有 27 个活裸 shell + 9 个 `agent-T-x` 孤儿 shell。
   - **每轮续跑/重派再多 1 个 fleet 终端**：`resume`（无头）每次都 `terminal.create` 一个新终端；重派（新 worktree `-N`）也是新终端。只有最后一个 paneKey 被记录，前面的成孤儿。**【实测】** 8 个任务出现「distinct fleet 终端 > 1」，合计多出 11 个。
   - **数字对账（实测）**：当前存活 **85** 个终端 = **48 个被 `launched.paneKey` 记录（fleet/agent 自建）** + **37 个未被记录（宿主补的 shell 等）**；其中 **26 个已孤儿化（worktree 已删）**。DB 侧 **67 任务 / 52 个派发过 / 100 条 `launched` / 63 个 distinct paneKey / 62 个 distinct workspace**。

5. **风险**：① 每个裸 PowerShell 是一个真实进程，长期累积吃内存/句柄；② `terminal.list` 每 workspace 上限 **50** 条（`plugin-host-api-workspace-context.ts:5`），超过即截断，排障会「看不见」；③ 插件「可关闭终端」的内存白名单上限 **128** 条、满了淘汰最旧（`plugin-opened-terminals.ts:7`），终端持续增长会先丢掉老终端的关闭权；④ **Windows 上活着的 shell 的 cwd 就在 worktree 里**（preview 实测 `PS C:\...\agent-T-66>`），删目录会被占用 → 历史现象 `git worktree remove` 报 `Permission denied`/`Device or resource busy` 与此**高度一致**；⑤ 派发名额本身由调度器按任务算，不直接被终端数拖垮，但宿主句柄/tab 噪声会间接劣化体验（**未验证**存在硬性「终端总数」上限）。

6. **处置要点（详见 §Q5）**：插件应「**只关自己开的、且在收口/回收时关全部历史 paneKey**」；**不要**试图关宿主补的裸主终端（会 `action_failed`，因为不在插件打开白名单里）——那属于**宿主缺口**（需要宿主 `workspace.remove` 连带回收终端，或允许插件随 `workspace.create` 关闭其派生终端）。worktree 自动回收目前是**纯提示**，无宿主 API 直连（本检出无 `workspace.remove`）。

---

## 1. 证据基座（命令与数据源）

### 1.1 生产库只读快照（实测）

为避免污染生产 WAL，复制三件套到 `os.tmpdir()` 后用 `node:sqlite` 以 `readOnly` 打开：

```
cp  fleet.db{,-wal,-shm}  →  <os.tmpdir()>
node -e "new DatabaseSync(copy,{readOnly:true}) ..."
```

表结构与行数（**实测**）：

```
_fleet_migrations 5
tasks 67     runs 69     events 1703     interventions 155     audit 926     kv 3
```

`events` 里 `launched` 共 **100** 条，`recycle_hint` **36** 条（涉及 34 个任务）。`audit` 里与终端相关仅有：`task.cancelled` 7、`task.cancel_skipped` 1——**没有任何 `terminal.close` 成功/尝试的审计**（因为 close 走 host 调用，不落 audit 是设计）。

### 1.2 实时终端清单（实测）

```
ORCA_BACKGROUND_LAUNCH=1 orca terminal list --json --limit 500   # → 85 条 terminals
```

每条含 `handle / worktreePath / branch / title / paneTitle / orphaned / preview / recordedPaneKey`。
分类统计（**实测**）：

| 类别（判定口径）                                         | 数量   | 是否被 `launched.paneKey` 记录 |
| -------------------------------------------------------- | ------ | ------------------------------ |
| 程序标题 `◇/✦ Qoder CLI`（TUI agent 终端）               | 14     | 13 记录 / 1 孤儿未记录         |
| `paneTitle = "fleet T-x"`（无头 fleet 终端）             | 20     | 20 记录                        |
| tab 标题 `fleet T-x`（旧格式 fleet 终端，worktree 已删） | 9      | 9 记录                         |
| tab 标题 `ADMIN:…powershell.exe` 且 `paneTitle` 空       | 33     | 6 记录 / 27 未记录             |
| tab 标题 `agent-T-x`（worktree 已删的宿主 shell）        | 9      | 0 记录                         |
| **合计**                                                 | **85** | 记录 **48** / 未记录 **37**    |

- `orphaned=true`：**26** 个（worktree 已删、无 window 承载的分离终端）。
- 权威归属口径：**以 `launched` 事件的 `paneKey` 为准**。`title` 不可靠——同一 `terminal.create` 建的 fleet 终端，`title` 可能被 PowerShell 覆盖成 `ADMIN:…powershell.exe`；`fleet T-x` 有时落在 `paneTitle`、有时是旧版落在 tab `title`。

### 1.3 关键源码 file:line（代码证据索引）

- 派发：`worker/host/orca-runner.mjs` 的 `launch`(784-809)、`launchHeadless`(503-536)、`resume`(828-906)、`cancel`(912-918)。
- 关闭编排：`worker/host/task-actions.mjs` 的 `pause`(923-936)、`cancelTask`(946-981)、`cancelTaskTerminal`(993-1038)、`approve`(865-896)、`reject`(898-921)。
- 宿主 `workspace.create`：`src/main/plugins/workers/host-api/plugin-host-workspace-create-bindings.ts`（无 agent 只建 worktree：108-115；带 agent 走 `agent.launch` 并记录终端：118-140）。
- 宿主 `terminal.create/close`：`plugin-workspace-method-bindings.ts:112-128`（create 记录归属）、`plugin-host-terminal-method-bindings.ts:90-103`（close 归属闸门）、spec `src/shared/plugins/workers/plugin-host-api-terminal-methods.ts:69-80`。
- 宿主补主终端：`src/main/runtime/workspaces/startup/runtime-worktree-terminal-provisioning.ts:229-238`；判据 `src/shared/worktree/creation/worktree-first-surface.ts:2-14`。
- 插件可关闭终端白名单：`src/main/plugins/workers/host-api/plugin-opened-terminals.ts`（内存 Map、上限 128、禁用/失权清空）。
- `terminal.list` 每 workspace 上限：`src/shared/plugins/workers/plugin-host-api-workspace-context.ts:5`（`=50`）。

> 注：任务书指定的 `plugins/fleet-console/.orca/types/orca-host/index.d.ts` **在本检出中不存在**（`plugins/fleet-console/.orca/` 目录都没有），应为插件构建期生成物。本报告改用**仓库内权威源**（上文 `src/shared/plugins/workers/plugin-host-api-*.ts` 与 `orca-host.mjs` 的 JSDoc 行号引用）作为宿主方法/参数依据。**【未验证：该生成物与实际安装版本是否一致】**

---

## 2. 逐问回答

### Q1：这些终端分别是谁建的？派发链与宿主行为对清

**派发链（两种底座，二选一，不会同时走）：**

- **TUI 底座**（`orca-runner.mjs:784-809`）：
  1. `workspace.create { projectId, name:'agent-T-x', baseBranch?, agent, prompt, setup:'skip', open:false }`
  2. 宿主侧（`plugin-host-workspace-create-bindings.ts:118-140`）转成 `agent.launch { target:{kind:'create-worktree'}, agent, presentation:'background', launchSource:'plugin', prompt }` → 建 worktree **并在其中起 1 个 agent 终端**，`recordPluginOpenedTerminal` 记录它；返回 `{ workspaceId, terminalId }`。
  3. 该 `terminalId` = 时间线 `launched.paneKey`。
  - 因为 `agent.launch` 提供了「主 surface」，`shouldSeedWorktreePrimaryTerminal` 判否 → **不再额外补裸 shell**（实测：TUI 的 agent-T-1/T-2/T-51 工作区只有 Qoder 终端）。

- **无头底座**（`orca-runner.mjs:503-536`）：
  1. `workspace.create { projectId, name:'agent-T-x', baseBranch?, setup:'skip', open:false }`（**无 agent**）
  2. 宿主侧（`plugin-host-workspace-create-bindings.ts:108-115`）只做 `worktree.create` → 返回 `{ workspaceId }`（**不返回 terminalId**）。
  3. 但 `worktree.create` 的运行时在「无主 surface 且调用方未自报提供 surface」时会**补一个裸主终端**（`runtime-worktree-terminal-provisioning.ts:229-238` → `host.createTerminal(selector, surfacing)`，无 title/command；`worktree-first-surface.ts:2-14` 判据）。
  4. 随后插件 `terminal.create { workspaceId, title:'fleet T-x', command }`（`orca-runner.mjs:525-529`）建 **fleet 终端**，`plugin-workspace-method-bindings.ts:112-128` 记录归属，返回的 `terminalId` = `launched.paneKey`。
  - 结果：**同一 worktree 下有 2 个终端**——`fleet T-x`（我们建的、已记录）+ 裸 PowerShell（宿主补的、未记录）。

**归属对照表（把「标题」映射到「创建者」）：**

| 终端外观                                     | 创建者                                                       | 步骤                     | 是否进 `launched.paneKey` | 证据                                                                                                                    |
| -------------------------------------------- | ------------------------------------------------------------ | ------------------------ | ------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `◇/✦ Qoder CLI`                              | 宿主 `agent.launch`（由插件 `workspace.create{agent}` 触发） | TUI 派发                 | **是**                    | 实测：13/14 记录；代码 `plugin-host-workspace-create-bindings.ts:118-140`                                               |
| `paneTitle=fleet T-x` / tab `fleet T-x`      | **fleet 插件** `terminal.create`                             | 无头派发/续跑            | **是**                    | 实测：20+9+6 记录；代码 `orca-runner.mjs:525-529,877-881`                                                               |
| 裸 `ADMIN:…powershell.exe`（`paneTitle` 空） | **宿主** worktree 主终端                                     | `worktree.create` 自动补 | **否**                    | 实测：27 未记录（+6 记录是 fleet 终端被 PowerShell 覆盖标题）；代码 `runtime-worktree-terminal-provisioning.ts:229-238` |
| `agent-T-x`（孤儿、worktree 已删）           | **宿主** worktree 主终端（初始标题=worktree 显示名）         | 同上                     | **否**                    | 实测：9 个全未记录、全 `orphaned`                                                                                       |

**「裸 PowerShell 是宿主为 worktree 建的还是我们建的？」→ 宿主建的。** 决定性实测：worktree `agent-T-40`（DB 任务 `T-40`，`qoder-cli`，`done`）下两个终端：

```
term_a29435ce…  orphaned=false rec=YES  title="管理员:…powershell.exe" paneTitle="fleet T-40"   ← 我们 terminal.create 的
term_03c50660…  orphaned=false rec=no   title="管理员:…powershell.exe" paneTitle=undefined      ← 宿主 worktree 主终端
```

`T-40` 在 DB 里只有 **1 条** `launched`（`distinctPane=1`），插件只调用了 1 次 `terminal.create`；第二个终端不可能是插件建的 → 来自宿主的 worktree 主终端补建。**【实测】**

> 关于「`agent-T-x` 与 `fleet T-x` 成对」的用词修正：成对的其实是「`fleet T-x`（我们的）」+「宿主裸主终端」。那 9 个 `agent-T-x` 是**同一类宿主主终端**，只因所在 worktree 已被删除而孤儿化，tab 标题退回了初始的 worktree 名 `agent-T-x`。**它们不是 fleet 建的。**（TUI 任务 `T-37` 也出现一个 `agent-T-37` 孤儿 shell，本检出无法回溯其创建时刻，列为 §5 未验证细节。）

### Q2：收口/取消/暂停/worktree 回收后，终端关没关？谁负责关？代码里有没有关闭调用点？

**结论：只有 `pause` 和 `cancel` 会关终端，且只关「最后一条 `launched` 的 paneKey」。其余路径一律不关。全仓 `terminal.close` 仅 2 个调用点。**

实测（grep 全 worker，排除 test）：

```
orca-runner.mjs:917:  await host.terminal.close({ terminalId: payload.paneKey })
task-actions.mjs:1019: else await host.terminal.close({ terminalId: paneKey })
fleet-store.mjs:660:   state.db.close()      # ← SQLite 自关，与终端无关
```

调度器 `fleet-scheduler.mjs` **没有任何** `terminal.close`；observer 同样没有。**【实测】**

按动作逐条（`task-actions.mjs`）：

| 动作                                                   | 状态迁移 | 是否关终端                     | 证据                                                                                     |
| ------------------------------------------------------ | -------- | ------------------------------ | ---------------------------------------------------------------------------------------- |
| `pause`（running→paused）                              | 是       | **关**（`cancelTaskTerminal`） | `task-actions.mjs:923-936`（调用 933），`993-1038`                                       |
| `cancel`（→failed）                                    | 是       | **关**（若有过 `launched`）    | `946-981`（调用 977）                                                                    |
| `approve`（wait_review→**done**）                      | 是       | **不关**                       | `approve` 865-896：只 `recordRecycleHint`(890) + 尝试 PR，无 close                       |
| `reject`（→failed）                                    | 是       | **不关**                       | `898-921`：只 `recordRecycleHint`(918)                                                   |
| 无头自然完成（`headless_result` → wait_review/failed） | 是       | **不关**                       | 调度器 ingest 只 appendEvent/transition，无 close（`fleet-scheduler.mjs` grep 无 close） |
| 超时收口（timeout→failed）                             | 是       | **不关**                       | 同上                                                                                     |
| F-405 worktree 回收                                    | 纯提示   | **不关**（且不自动回收目录）   | `surface/cleanup.mjs` `recycleHint`：文案明说「插件不会自动回收」                        |

**「谁负责关？」→ 名义上插件负责（`runner.cancel`→`terminal.close`），但只在 pause/cancel 触发；收口后没有任何一方主动关，宿主默认也不主动回收插件开的后台终端。** 于是 `done`/`failed` 后的终端一直挂着。实测：22 个 `done` 任务的 worktree 仍持有共 **42** 个活终端；`running` 3、`wait_review` 1、`failed` 1 个 worktree 也各持活终端。

**能否关宿主补的裸主终端？→ 不能（宿主缺口）。** `terminal.close` 只允许关「焦点 workspace 的」或「本插件自己开的（`terminal.create`/`agent.launch`）」；其它一律 `action_failed`（spec `plugin-host-api-terminal-methods.ts:69-80`；闸门 `plugin-host-terminal-method-bindings.ts:90-103`）。宿主补的主终端由运行时 `worktree.create` 内部创建，**未经** `recordPluginOpenedTerminal`，**因此不在插件白名单里** → 即使插件拿到它的 handle 也关不掉。**【代码推断，强证据】**

> 白名单是**宿主主进程内存**里的 `Map<pluginId, Set<terminalId>>`（`plugin-opened-terminals.ts:9-22`），不在 worker 进程里，故 worker 重启不会丢（好）；但**上限 128，满了淘汰最旧**（`:7,15-20`），禁用/失权/卸载会整组清空（`:32-57`）。当前 63 个 fleet 终端 < 128，尚未触发淘汰；若继续增长，**最老的 fleet 终端会先失去关闭权**。

### Q3：泄漏是「每任务固定多一个」还是「每轮派发/续跑多一个」？给出可核对数字

**两者都有，机制不同：**

- **固定多一个（宿主 shell）**：每个**无头** worktree 恒定 +1 个宿主裸主终端，创建后无人关。
  - 实测：无头底座 **42** 个 distinct runId（=42 次 worktree 创建）；当前活裸 shell = 27（未记录、`paneTitle` 空）+ 9（孤儿 `agent-T-x`）= **36**（少数 worktree 的裸 shell 已被人工/连带关闭）。
- **每轮再多一个（fleet 终端）**：无头 `resume` 每次 `terminal.create` 新终端（`orca-runner.mjs:877-881`）；重派到新 worktree `-N` 也新终端。只有最后 `paneKey` 被记录，**历史轮次的 fleet 终端全成孤儿**。
  - 实测「distinct fleet 终端 > 1」的任务（即发生了多轮）：`T-1(2) T-2(2) T-18(3) T-22(2) T-23(2) T-31(3) T-34(2) T-51(3)`，合计多出 **11** 个（19−8）。
  - 典型：`T-18` 三条 `launched` 先后指向 `term_662ac87c`(agent-T-18)、`term_78fffc66`(agent-T-18-2)、`term_a6aebad2`(agent-T-18-2 内 resume) → 3 个 fleet 终端，收口只可能关最后一个。

**注意**：`launched` 事件**不等于**终端数。`100` 条 `launched` 里有相当一部分是**同一 paneKey 的重唁**（拿到 `sessionId` 后补写一条 `launched`，见 `fleet-scheduler.mjs` 的 `captureHeadlessSessionId`）。故：

- **100** 条 `launched` ≠ 100 个终端；
- 真正的 fleet 终端数 = **distinct paneKey = 63**（= 无头 43 + TUI 20）；
- 当前仍活着的 fleet/agent 终端 = **48**（其余 15 已被关/退场/随 worktree 消失）。

**可对账总表（实测）：**

| 指标                                         | 数值                   |
| -------------------------------------------- | ---------------------- |
| 任务总数 / 派发过 / 从没派发                 | 67 / 52 / 15           |
| `launched` 事件数                            | 100                    |
| distinct `paneKey`（fleet/agent 自建终端数） | 63（无头 43 + TUI 20） |
| distinct `runId`（workspace 数）             | 62（无头 42 + TUI 20） |
| 当前存活终端                                 | 85                     |
| ├ 被 `launched` 记录（自建）                 | 48                     |
| └ 未被记录（宿主 shell 等）                  | 37                     |
| 孤儿化终端（worktree 已删）                  | 26                     |
| `done` 任务仍持有的活终端                    | 42                     |
| 多轮任务多出的 fleet 终端                    | 11                     |

### Q4：风险评估

1. **宿主资源/句柄（实测 + 推断）**：每个裸 PowerShell 是独立进程（preview 实测 `PS C:\...>` 常驻）。85 个终端累积占用内存、pty 句柄与 tab 资源；26 个孤儿 pty 已无 window 承载但仍登记在册。**【实测：数量】【未验证：具体内存/句柄占用曲线】**
2. **`terminal.list` 截断（实测 + 代码）**：每 workspace 上限 **50**（`plugin-host-api-workspace-context.ts:5`），超限 `truncated=true`。本诊断时单 worktree 最多 2 个，暂未触发；但单 worktree 若反复 resume 累积，会先撞 50 上限导致「列不全、排障失真」。
3. **关闭权丢失（代码推断，强）**：插件可关白名单上限 128、FIFO 淘汰（`plugin-opened-terminals.ts:7,15-20`）。终端持续增长跨过 128 后，最老 fleet 终端**连 cancel/pause 都关不掉**（close 时不在白名单 → `action_failed`）。
4. **Windows 上 worktree 目录删不掉（实测现象 + 代码推断）**：活着的 shell 的 cwd 就在 worktree 目录里（`terminal.list` 的 `preview` 实测为 `PS C:\Users\...\agent-T-66>`），Windows 对「被进程占用 cwd/句柄」的目录删除会失败 → 与历史现象 `git worktree remove` 报 `Permission denied` / `Device or resource busy` **高度契合**。`done` 任务仍有 42 个活终端 = 42 个潜在「占用者」。**【实测：占用者存在】【代码推断：删除失败机理】【未验证：本机复现日志】**
5. **后续任务派发（名额）**：调度器并发按**任务**算，不直接受终端数限制（**代码推断**：`fleet-scheduler` 无终端计数门控）。但宿主 tab/句柄噪声、`terminal.list` 截断、`agents.list`/`workspace` 状态读取可能变慢或失真，间接劣化派发与收口判定。**【未验证：是否存在宿主级「终端总数」硬上限】**

### Q5：处置建议（插件侧 vs 宿主缺口，标明证据强度）

> 本节只给方案与理由，不含实现代码。

**A. 插件侧（可自行落地）**

- **A1. 收口即关终端，且关「全部历史 paneKey」而非最后一个。** 现 `cancelTaskTerminal` 只读最后一条 `launched`（`task-actions.mjs:1002-1019`）。应改为：对 `done`/`failed`/`reject`/无头自然完成/超时收口，遍历该任务**所有** `launched.paneKey` 逐个 `terminal.close`（去重、只关仍活着的）。理由：fleet 终端都经 `terminal.create` 记录为插件所有，宿主允许关；这能止住「每轮多一个」。**【代码推断，强：基于 §Q2 白名单机制 + §Q3 多轮数字】**
- **A2. 只关「自己建的」，绝不尝试关宿主裸主终端。** 宿主主终端不在插件白名单，close 必 `action_failed`；且它在 `worktree.create` 内部创建、插件从未拿到 handle。正确做法是**不碰它**，把它交给宿主（见 B1）。理由：避免制造失败审计噪声。**【代码推断，强：`plugin-host-api-terminal-methods.ts:69-80`】**
- **A3. 在收口/回收提示里显式区分「fleet 终端已关 / 宿主主终端需随 worktree 删除一起收」。** 现有 `recycleHint`（`surface/cleanup.mjs`）只说「本任务可回收、插件不会自动回收」，未提终端。补一句「本任务 fleet 终端已关闭；worktree 自带主终端请随目录一并删除」能让操作者知道为何还有 shell。**【代码推断】**
- **A4. 记录「终端的创建轮次」以支持批量清理。** 每次 `launch`/`resume` 落 `launched` 时已带 paneKey；可在 store 侧维护「该任务全部 paneKey 集合」（现在只取 last）。理由：A1 需要「全部」而非「最后」。**【代码推断】**
- **A5.（可选）在工作区 `done` 后、且用户确认回收时，先关本任务 fleet 终端再提示删目录**——降低 Windows 占用概率。但这仍解决不了宿主裸主终端的占用，需配合 B1。**【代码推断 / 部分未验证】**

**B. 宿主缺口（需宿主侧补，插件无法单独收口）**

- **B1. 让「插件触发的 `workspace.create`」能连带关闭其派生的 worktree 主终端，或干脆不为「调用方明确会自建终端」的 create 补裸主终端。** 现状：无头 `workspace.create` 无 agent → 宿主按 `shouldSeedWorktreePrimaryTerminal` 补一个裸 shell（`runtime-worktree-terminal-provisioning.ts:229-238`），而插件又要自己 `terminal.create`，造成「1 worktree 2 终端、宿主那个永远没人关」。可考虑：① 新增 create 入参（如 `callerProvidesSurface:true` / `seedPrimaryTerminal:false`）让插件声明「终端由我建、别补」；或② 把补建的主终端也计入 `recordPluginOpenedTerminal`，让插件可关。**这是当前「每任务固定多一个」的直接根因。**【代码推断，强】**
- **B2. 提供 `workspace.remove`（连带回收其终端）。** `surface/cleanup.mjs` 注释已指出「新宿主 ≥ terminal.create env 那批出现 `workspace.remove`（commit 4914227e），但本插件 engines 地板 1.4.291、`.orca/types` 尚未包含」。本检出 `src/shared/plugins/workers/**` grep **未见** `workspace.remove`（**【实测：本检出无】**），故插件只能给「手工回收提示」。宿主应把「删除 worktree → 关闭其全部终端（含主终端）→ 再删目录」做成原子动作，才能根治 Windows 占用。**【代码推断 + 部分未验证（取决于升级后的 host API）】**
- **B3. `terminal.close` 白名单上限 128 的淘汰策略**适合防泄漏，但**不该让「淘汰」变成「永久失去关闭权」**——可考虑按插件仍存活的终端做惰性校验，或对「被 time-line 记录为任务终端」的 handle 保留关闭权。**【代码推断，弱：属宿主策略取舍】**

---

## 3. 未验证项

1. **`.orca/types/orca-host/index.d.ts` 的实际内容**：本检出无此文件（构建期生成物）。报告改用仓库内 `src/shared/plugins/workers/plugin-host-api-*.ts` 与 `orca-host.mjs` JSDoc 作权威源；需在**实际安装的插件包**里核对该生成物与本报告的方法/参数描述是否一致。**【未验证】**
2. **`agent-T-37`（TUI 任务）也出现一个宿主主终端孤儿**：按 `shouldSeedWorktreePrimaryTerminal`，TUI 有 agent 主 surface 应判否不补；但实测存在 `agent-T-37` 孤儿 shell。本检出无法回溯其创建时刻（worktree 已删、无对应 `terminal.create` 记录），可能是历史版本行为或 agent 退出后残留主 shell。**【未验证】**
3. **Windows 删除失败的本机复现日志**：本报告只证明「活终端 cwd 在 worktree 内」这一占用条件成立；未在本环境实跑 `git worktree remove` 复现 `Permission denied`。**【未验证】**
4. **宿主是否存在「终端总数」硬上限 / 句柄上限**：未在源码中定位到全局终端数量上限；`PLUGIN_WORKSPACE_TERMINAL_LIMIT=50` 仅作用于 `terminal.list` 返回值截断，不是创建上限。**【未验证】**
5. **具体内存/CPU 占用曲线**：未量化 85 个终端（含 26 孤儿）的进程级资源占用。**【未验证】**
6. **为什么 27~36 个宿主裸 shell 中有一部分 `paneTitle` 空、一部分带 `fleet T-x`**：`title`/`paneTitle` 的落地时机与 PowerShell 覆盖行为存在版本差异，属宿主细节，未逐一坐实。**【未验证（不影响归属结论：以 `paneKey` 为准）】**

---

## 附录：本次探查命令清单（全部只读）

1. `orca --version` → `1.4.295`
2. `orca terminal --help` / `orca terminal list --help` / `orca workspace list --help`（后者不存在，仅用于确认命令面）
3. `ORCA_BACKGROUND_LAUNCH=1 orca terminal list --json --limit 500`（85 条终端，写出到临时文件分析；未聚焦、未抢窗口）
4. 只读拷贝生产库三件套到 `os.tmpdir()` 后用 `node:sqlite`（`readOnly:true`）做：
   - schema dump / 行数统计
   - `tasks`（67）状态/`agent_kind`/`worktree_path`
   - `events kind='launched'`（100 条）→ 按任务聚合 distinct `paneKey`/`runId`、识别多轮任务
   - `events`/`audit` kind 直方图
   - 终端清单与 DB `paneKey` 交叉对账（记录/未记录、孤儿、按 worktree 分组）
5. `grep` 全 `plugins/fleet-console/worker`（排除 test）定位所有 `.close(` 调用点；`grep` 调度器/observer 确认无 close。
6. 阅读宿主源：`src/main/plugins/workers/host-api/{plugin-host-workspace-create-bindings,plugin-workspace-method-bindings,plugin-host-terminal-method-bindings,plugin-workspace-projection,plugin-opened-terminals}.ts`、`src/main/runtime/workspaces/startup/runtime-worktree-terminal-provisioning.ts`、`src/shared/worktree/creation/worktree-first-surface.ts`、`src/shared/plugins/workers/plugin-host-api-terminal-methods.ts`。

> 未对生产库做任何写操作；未修改任何既有文件；`orca` 仅执行只读查询类子命令（list/help/version）。
