# WP4.3 / F-403 上游提交交接

这份文档只为解决一件事：**代码与证据都已就绪，唯一缺的是认证写通道（token + 可推的 remote）**。
只读通道已确认可用，上游状态可随时复查（见 §8）。等凭据与 remote 到位（或换一台有 GitHub 登录态的
机器）时，按下面步骤能直接跑通，不需要再回头看会话记录。

## 0. 为什么现在提不了（2026-12-08 13:20 实测，**2026-12-09 03:57Z 复核修订**，见 §8.1）

| 事实                                                                                                                                                                           | 证据                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ~~`github.com` 与 `api.github.com` 被 hosts 指到 `127.0.0.1`~~ —— **本条已过期**（2026-12-09 03:57Z 复核：hosts 里 github 条目 **0 处**，两条都返回 `200` + 真实 IP，见 §8.1） | `curl -w "%{http_code} %{remote_ip}"` 两条都返回 `000 127.0.0.1`；`C:/Windows/System32/drivers/etc/hosts` 里可见 `127.0.0.1 api.github.com` 等条目（`codeload.github.com` 不在屏蔽名单）—— 以上是 12-08 13:20 的现场，保留备查                                 |
| 但**只读通道一直是可用的**：hosts 即便生效也只挡 shell/curl 侧的 DNS 解析                                                                                                      | WebFetch / WebSearch 走应用自己的网络路径，12-09 03:32–03:35Z 实抓上游 main 的 `orca-host.d.ts`、`plugin-host-methods.ts` 与 issue/PR 搜索全部成功；12-09 起 shell/curl 侧也通（`github.com` → `200 57.155.223.240`、`api.github.com` → `200 20.205.243.168`） |
| 现在真正缺的是**认证写通道**                                                                                                                                                   | 无 `gh`（`command -v gh` 空）、不得使用任何 token、`D:/project/orca` 无 remote → `git push` 与 API 建 PR 都走不通；匿名 REST **读**已可用（`api.github.com/rate_limit` → 200）                                                                                 |
| 这是用户自己的网络控制                                                                                                                                                         | 约定：**不改 hosts、不用 `--resolve` 绕**，也不改用 IP 直连（本次核查确认未绕行：环境变量里没有任何 proxy 项，`git config --global` 里既无 `url.*` insteadOf 也无 `http.*` 代理项，均为空）                                                                    |
| 本机没有 `gh`                                                                                                                                                                  | `command -v gh` → 未安装                                                                                                                                                                                                                                       |
| 本地没有可推的上游 remote                                                                                                                                                      | `D:/project/orca`（本仓库 origin）`git remote -v` 为空，只是快照检出（12-09 复核：仍为空）                                                                                                                                                                     |
| 历史上走 Git Data API 的通道同样不可用                                                                                                                                         | 那条路要 `api.github.com`，上面已确认被解析到本地 —— 12-09 复核：匿名 GET 已可用，**写**操作仍需 token                                                                                                                                                         |

## 1. 已备好的东西（逐条核实过，不是估计）

分支 `fleet-wp43-upstream`，基线 `9cb636c4`，HEAD `0c73d225`，6 个提交 / 13 文件 / `+696 -31`。

| 提交                    | 内容                                                   | 落点                                                                                                                                                                                                                        | 插件侧消费者（真机已跑通）                                           |
| ----------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `d59434e7`              | `workspace.create` 返回 worktree 的 `path` 与 `branch` | `plugin-host-workspace-create-bindings.ts`(+18)、`plugin-host-api-workspace-create.ts`(+9)、同名 `.test.ts`(+88)                                                                                                            | F-105：任务行里的 `worktree_path` 就是它给的绝对路径（archive §2.4） |
| `4914227e`              | `workspace.remove` 真删插件自己建的 workspace          | 新增 `plugin-created-workspaces.ts`(+60)、`plugin-runtime-binding.ts`、`plugin-host-methods.ts`、`create-bindings.test.ts`(+159)                                                                                            | F-405：`fleet.cleanup` 的回收口径依赖它（archive §2.4 的回收提示）   |
| `abdddcec`              | `terminal.read` 带 cursor 的增量读                     | `plugin-host-workspace-method-bindings.ts`(+22)、`plugin-host-api-workspace-methods.ts`(+16)、`plugin-host-api-1-11.ts`、`plugin-host-api-releases.ts`、`method-bindings.test.ts`(+80)、`docs/reference/plugin-host-api.md` | F-203：聚焦终端只拉增量，不整屏重读（archive §2.1 出图）             |
| `4a92c649`              | `terminal.create` 可为要跑的命令注入 `env`             | `plugin-host-api-workspace-methods.ts`(+28)、`method-bindings.ts`(+3)、`method-bindings.test.ts`(+70)、文档                                                                                                                 | 执行基线 B：无头 CLI 的 `GH_TOKEN` 只走进程环境（README §3.1）       |
| `53706793` + `0c73d225` | `agent.usage` 设计说明（按 session 归因插件成本）      | 新增 `docs/reference/plugin-host-api-agent-usage-proposal.md`(+61/+2)                                                                                                                                                       | F-303：目前只有 turns/tokens 差值可记（archive §2.5）                |

新增测试合计 **397 行**（两个测试文件），已跑过：18 例通过、schema 重生成零差异、`tc:node` 与 `lint` 干净
（见 `FLEET-CONSOLE-PRD.md` §8.1 第 10 条）。

### 1.1 与上游 main 的对账（2026-12-09 03:52–03:58Z 实抓，命令见 §8.2）

上表四个 `feat` 提交**全部是相对上游 main 的全新增量，上游一条都没有**：

| 提交       | 上游 main 现状（`resources/plugins/types/orca-host.d.ts` @ main）                                                                                                                     | 判定   |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| `d59434e7` | `workspace.create` 的 result 仍是 `{ workspaceId, terminalId? }`（:244），不返回 `path` / `branch`                                                                                    | 上游无 |
| `abdddcec` | `terminal.read` 的 params 仍是 `{ terminalId, maxLines? }`（:195），无 cursor                                                                                                         | 上游无 |
| `4a92c649` | `terminal.create` 的 params 仍是 `{ workspaceId, title?, command? }`（:189），无 `env`、也无 argv 通道                                                                                | 上游无 |
| `4914227e` | 类型文档的方法清单只有 `workspace.readContext / list / open / rename / create`；`plugin-host-methods.ts` 的 mutation 审计 case 里 workspace 类只有 `case 'workspace.create':`（:185） | 上游无 |

## 2. 离线搬运（已验证）

```
git bundle create D:/project/fleet-wp43-upstream.bundle --ancestry-path 9cb636c4..fleet-wp43-upstream
```

产物 18,185 字节，`git bundle verify` 结果 `is okay`，要求对方持有基线 `9cb636c4`。
换机器后：`git fetch D:/project/fleet-wp43-upstream.bundle fleet-wp43-upstream:wp43`。

## 3. 建议拆成 2 个 PR + 1 个 issue（验收口径是「至少提 2 个 PR」）

- **PR-1 `feat(plugins): workspace lifecycle for plugin-created worktrees`** —— `d59434e7` + `4914227e`。
  两个提交共享 `plugin-created-workspaces.ts` 这块所有权登记，拆开 review 反而看不懂。
- **PR-2 `feat(plugins): terminal.read cursor and terminal.create env`** —— `abdddcec` + `4a92c649`。
  都是 `terminal.*` 的读取/启动参数扩展，落在同一组 bindings。
- **Issue-3（不是 PR）** —— `agent.usage` 设计说明。`resultSince` 这层机制上游还没定，
  按上游 `AGENTS.md` 的取向（测试只覆盖纯逻辑、API 形状要先讨论），先开 issue 收意见再决定是否落 API。

**状态标签（2026-12-09 核查，逐条见 §8.3）**：PR-1 / PR-2 = **代码已备好于分支、上游 0、未提交**；
Issue-3 = **说明文档已备好、未提交**；§7 的 PR-3..PR-6 则**连代码都还没写**，别把它们当成也备好了。

## 4. 提之前必须先补的三件事（别省）

1. **先开 issue**：上游要求外部贡献者用 `Fixes #` 挂 issue，所以 PR-1 / PR-2 各需一条对应 issue。
2. **fail-on-revert 记录**：上游 Testing 清单明确要求「每个新增测试在不改实现时都会失败」。
   这 397 行测试目前只证明了「全绿」，还没做只删实现不删测试的红线验证——补上再提。
3. **三个待上游拍板项**（PRD §8.1 第 10 条），要写在 PR 描述里让 maintainer 选：
   - 占位发版号 `PLUGIN_HOST_API_1_11_SINCE = '1.4.261'`（不知道下一个真实版本号）；
   - 文档表格里缺「result 字段从哪个版本开始有」的机制，`terminal.read` 的 cursor 语义要定；
   - `workspace.remove` 在 `removed:false` 且状态不是 `removing` 时即丢弃所有权登记、不给重试——
     这是设计选择，PR 里要挑明（checkout 必须保留的前提下才这样）。

## 5. PR 模板字段怎么填

base 用 **`main`**（注意：和 DeepTutor 要求 `dev` 相反）。标题 ≤70 字符。模板段落顺序照仓库：
ELI5 / What Changed / Why / Linked Issue / Visual Proof / Testing / Performance / Risk / AI Disclosure /
Review / Notes / Checklist。

- **Visual Proof**：本插件就是这些 API 的现网消费者，素材直接取 `docs/regression-archive.md`：
  §2.4 的 `fleet.cleanup` 绝对路径 + `git worktree list` 前后对比（对应 PR-1），
  §2.1 的看板/终端真机截图与 §2.7–§2.8 的 `headless_result` 事件记录（对应 PR-2）。
  截图用 `orca plugin shot`；跑应用或测试带 `ORCA_BACKGROUND_LAUNCH=1`（上游 `AGENTS.md`）。
- **gate**：`pnpm check:changed`；**禁止 `--no-verify`**（同一条纪律也落在插件自己的 push 上，`ec5685d9`）。

## 6. F-403 的 DeepTutor 真实 PR（同一道墙，解锁后一条链就通）

代码侧已验到「映射命中 → 缺 token 跳过」这一步（archive §2.4 的 `prError`），差的只是 token 与网络：

1. `githubTokenProvider` 注入点给一个只活在进程环境里的 PAT（`pr.mjs` 里 push 走 `GH_TOKEN` +
   内联 credential helper，URL 作位置参数，不建 remote、不写 `.git/config`；错误消息一律 `redact()`）。
2. `approve` 后 `createPullRequest` 参数：`upstreamRepo=HKUDS/DeepTutor`、`forkRepo=wmym/DeepTutor`、
   `headBranch=fleet-agent/agent-<taskId>`、`baseBranch=dev`、`worktreePath=任务行里的绝对路径`。
3. 正文由 `buildPrBody` 合成（`Fixes #<n>` / 改动说明 / 测试说明 / 清单），标题 `clampPrTitle` 截到 70。
4. **不加 `--no-verify`**：上游仓库自己的 pre-push 钩子挡下就挡下，失败会落成 `prError` + audit，任务不卡住。

安全提醒：本会话里出现过明文 PAT，**务必在网络可用后立刻撤销并换新**。

**落盘核查更正（2026-12-09 波 S 实测）**：完整 40 位令牌在仓库工作树、全部历史提交、插件生产库
（tasks/events/audit/runs/kv）、宿主 AppData 日志、临时目录与 `ai-fleet-console` 仓中**均 0 命中**；
但**8 位前缀**曾作为扫描关键字写进审计散文，存在于历史提交 `7e393803` 与 `0362dc56`（工作树已抹除为
`<PAT前缀已抹除>`）。历史不改写（需 force push）。因此「没有进文件或提交」这句应理解为「令牌本体没有」，
前缀片段进过文档与历史 —— 撤销仍是必须动作。

---

## 7. 候选上游提交（波 S 派生，**尚未实现**，仅登记；2026-12-09 复核仍成立，逐条状态见 §8.3）

来源：`docs/terminal-leak-diagnosis.md`（T-67 只读诊断）与 `docs/live-completeness-audit.md` §22.7/§23。

| 候选 | 缺口                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 建议改法                                                                                                                                                                                                                                                                          | 证据                                                                                                                                                                                                                                                                                                                                 |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| PR-3 | 宿主为「无 agent 的 worktree」补一个裸主终端，插件既拿不到 handle 也不在可关闭白名单里 → 每个无头 worktree 恒定残留 1 个进程，且 Windows 上占住 worktree 目录（**2026-12-09 复核：登记未实现** —— 分支 6 个提交无一改动本行点名的三个文件，这些文件在树里都存在；上游同名文件最后一次提交是 `14945d6b` 2026-12-01T01:57Z，12-07 快照之后零动作。上游有同类开放项 **#51924**，真提时作锚点引用，见 §8.4）                                                                                                                            | ① `workspace.create` 增加入参（如 `seedPrimaryTerminal:false` / `callerProvidesSurface:true`）让调用方声明「终端我自己建」；或 ② 把补建的主终端也计入 `recordPluginOpenedTerminal`，使插件可关                                                                                    | `src/main/runtime/workspaces/startup/runtime-worktree-terminal-provisioning.ts:229-238`、`src/shared/worktree/creation/worktree-first-surface.ts:2-14`、`plugin-opened-terminals.ts:7,15-20`；实测 85 存活终端里 37 个未被 `launched` 记录                                                                                           |
| PR-4 | `workspace.remove`（已备好于 `4914227e`）若不连带关闭该 workspace 的全部终端，Windows 上删目录仍会被活 shell 的 cwd 占住（**2026-12-09 复核：登记未实现** —— `4914227e` 只动 7 个 workspace 生命周期文件，diff 里没有「先关该 workspace 全部终端 → 再删目录」的连带逻辑，与 terminal 相关的行只有文档表格和已有的 `installPluginOpenedTerminalPruning` 安装调用）                                                                                                                                                                   | 把「关闭该 workspace 全部终端（含主终端）→ 再删目录」做成原子动作                                                                                                                                                                                                                 | 诊断 §Q4 第 4 条：活终端 `preview` 实测为 `PS C:\...\agent-T-66>`；历史现象 `git worktree remove` 报 `Permission denied` / `Device or resource busy`                                                                                                                                                                                 |
| PR-5 | 宿主 `agent.status.changed` 的 `mainAgent.outcome` **声明有、真机恒缺**（`.orca/types/orca-host/index.d.ts:315`）→ 插件无法按结束原因分流（**2026-12-09 复核：登记未实现；本次核查范围是通道与 `workspace.remove`，`outcome` 的宿主侧填充未单独回查**）                                                                                                                                                                                                                                                                             | 宿主填充 `outcome`；若短期不做，请在类型文档里标注「不保证提供」，避免插件按声明实现死代码                                                                                                                                                                                        | T-65/T-61/T-62/T-63 四次收口的 `transition.detail.payload` 均无 `mainAgent`；`error_max_turns` 仍被收口成 `wait_review`（审计 §22.7）                                                                                                                                                                                                |
| PR-6 | `terminal.create` 的 `command` 只有一个**字符串**，宿主把它交给工作区 shell（本机是 Windows PowerShell）执行；插件无法预知 shell 方言，任何自造引号规则都会在某个 shell 上碎成多个参数（D22）。**且引用即使按对方言写对也无法无损**（D22c）：PowerShell 5.1 把字符串参数交给原生 exe 前会重拼 Win32 命令行，用双引号包裹却不转义内嵌双引号，对端 CRT 解析后**所有双引号消失**（**2026-12-09 复核：登记未实现** —— 上游 main 的 `terminal.create` params 仍是 `{ workspaceId, title?, command? }`，既无 `argv` 也未暴露 shell 种类） | ① `terminal.create` 增加 `argv: string[]`（或 `command` 之外的 `args`）入参，由宿主自己按平台规则拼命令行；或 ② 在插件类型文档里明确「`command` 由工作区默认 shell 解释，方言随平台而变且内嵌双引号无法保真」，并要求宿主暴露 shell 种类（如 `workspace.readContext` 回 `shell`） | 真机 T-66：同一条命令经 PowerShell 后真实 argv 为 108 段（AST 只见 2 段），CLI 报 `unknown option` 退出。真机 T-75（插件已按方言引用 + 加 `--` 终止符之后）：129 字符载荷的**全部双引号丢失**、单引号与反斜杠保留、argv 段数正确（审计 §24.10）；`plugin-host-api-terminal-methods.ts` 与 `.orca/types/orca-host/index.d.ts:188-192` |

插件侧已有兜底，不依赖上述上游项即可继续：**D19**（改用 result 行信号 + 收口前主动读终端尾部，取证时机待补有界重试 = D24）与
**D21**（终态/多轮时关闭本任务全部已记录 fleet 终端）。D22 的修复也在插件侧（引用按 shell 方言分派 + 提示词前插双横线终止符 + 派发失败检测），
但它只修掉「碎成多参数」这一半；「双引号丢失」这一半修不掉，只能绕——所以 T-76 把提示词改成**文件通道**（`--attachment` + 无引号指针），
从根子上说 **PR-6 的 argv 通道才是根治**：有 argv 就不需要借 shell 的引用规则传数据。

---

## 8. 2026-12-09 上游现状核查（只读）

来源：agent-T-95 的调研报告 `UPSTREAM-STATUS.md`（只存在于分支 `fleet-agent/agent-T-95`，**未并入本分支**，
结论折进本节）+ 本次逐条回命令复核。核查时间 **2026-12-09 03:32–03:38Z（T-95 实抓）与 03:52–03:58Z（本次复核）**。
本地命令均为只读（`log` / `show` / `diff` / `ls-tree` / `grep -a` / `curl` GET）；未改 hosts、未用
`--resolve` / `insteadOf` / 代理、未使用任何 token、未 push、未动安装目录。

### 8.1 通道现状：开头那句「唯一缺的是网络通道」原本是怎么错的，现在又变成什么

| 通道                                 | 现状                               | 命令与实测                                                                                                                                                                                                                                                                |
| ------------------------------------ | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| shell / curl → GitHub                | **可用**（12-08 看到的屏蔽已不在） | `grep -c -i github C:/Windows/System32/drivers/etc/hosts` → **0**（全文件 109 行）；`curl -w "%{http_code} %{remote_ip}"` → `github.com` `200 57.155.223.240`、`api.github.com` `200 20.205.243.168`；`nslookup github.com` → 57.155.223.240（解析器 192.168.31.1）       |
| WebFetch / WebSearch                 | **一直可用**                       | T-95 实抓上游 main 的 `resources/plugins/types/orca-host.d.ts`、`src/main/plugins/workers/host-api/plugin-host-methods.ts` 与 issue/PR 搜索全部成功（03:32–03:35Z）——hosts 只挡 shell 侧 DNS 解析，挡不到应用自身的网络路径                                               |
| 匿名 REST 读                         | **可用**                           | `api.github.com/repos/stablyai/orca`、`.../issues/51924`、`.../commits?path=…`、`.../search/issues?q=…` 均 200，未带任何 token；`api.github.com/rate_limit` → 200                                                                                                         |
| 单文件 raw 直链（shell 侧）          | **不稳，有等效替代**               | `curl --max-time 30 https://raw.githubusercontent.com/stablyai/orca/main/…` → exit 28（连上 185.199.110.133 后停滞）。等效可用路线：`api.github.com/repos/stablyai/orca/contents/<path>?ref=main` 配 `Accept: application/vnd.github.raw`（本次取回 8,388 B 与 27,159 B） |
| codeload 全量 tarball                | **带宽受限，未完成**               | `curl --max-time 30 https://codeload.github.com/stablyai/orca/tar.gz/refs/heads/main` → 200 但 exit 28，仅收到 937,601 B（~30KB/s）；T-95 用 `--max-time 460` 收到 22.3MB 同样 exit 28。详见 §8.5                                                                         |
| 认证写通道（`git push` / API 建 PR） | **仍不可用**                       | `command -v gh` → 未安装；`git -C /d/project/orca remote -v` → 空（只是快照检出）；本任务禁止使用 token                                                                                                                                                                   |

**准确口径**：**只读通道可用（可持续跟踪上游状态），认证写通道（`git push` / API 建 PR）仍不可用**。
所以「提不了 PR」的原因不是网络，而是**凭据与可推的 remote**——§0 表头已按此改准，原 12-08 的 hosts 证据保留备查。

**由此带来的新行动项**：上游状态核查**不必再等网络解禁**，任何时候都能走本节的只读路线复查
（尤其 §7 的 PR-3..PR-6 是否已被上游做掉）；建议在真正提交前先跑一遍 §8.2 的四路命令确认缺口仍在。

### 8.2 `workspace.remove` 现状判定：「等宿主升级」这条路已经死了

| 证据面                  | 命令（2026-12-09）                                                                                                                        | 结果                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 安装版运行时二进制      | `grep -a -o -E 'workspace\.remove[^d]' "$LOCALAPPDATA/Programs/orca/resources/app.asar"`                                                  | **0 命中**（版本串 `1.4.295`）。`grep -a -o -b 'workspace\.remove'` 的 2 处命中（偏移 17779670 / 17782746）上下文均为**只读事件名** `workspace.removed` 的前缀子串：`{"workspace.created":…,"workspace.removed":…}` 与 `emitEvent(kind==='created' ? 'workspace.created' : 'workspace.removed', …)`；`grep -a -o -E 'workspace\.removed'` 正好 2 命中 |
| 安装版类型文档          | 同目录 `plugins/types/orca-host.d.ts` → `grep -o -E 'workspace\.[a-zA-Z]+' \| sort \| uniq -c`                                            | HostMethods 的 workspace 方法只有 `readContext / list / open / rename / create`（另见 `openBoard`），事件 `workspace.created / removed / changed`，钩子 `workspace.create.before/after`；**没有 remove 方法**                                                                                                                                         |
| 上游 main               | `contents/resources/plugins/types/orca-host.d.ts?ref=main` + `contents/src/main/plugins/workers/host-api/plugin-host-methods.ts?ref=main` | 方法清单与安装版同一套，无 `workspace.remove`；chokepoint 的 mutation 审计 case 里 workspace 类只有 `case 'workspace.create':`（:185）                                                                                                                                                                                                                |
| 上游 issue / PR         | `search/issues?q=repo:stablyai/orca+workspace.remove`、同 query 加 `is:pr`                                                                | 均 **`total_count: 0`**                                                                                                                                                                                                                                                                                                                               |
| PR-3 点名文件的上游动作 | `commits?path=src/main/runtime/workspaces/startup/runtime-worktree-terminal-provisioning.ts`                                              | 最新 `14945d6b` **2026-12-01T01:57Z**（#53184 automations 启动时限）——**12-07 快照之后零动作**                                                                                                                                                                                                                                                        |

**可执行结论（一句话）**：**「等宿主升级带来 `workspace.remove`、从而解决 worktree 只增不减」这条路已经死了**——
1.4.295 没有这个方法（连未写进类型文档的隐藏实现都没有），上游 main 的公开痕迹里也没有。回收**仍然只能插件侧关终端
（D21）+ 人工删目录**。台账里任何「升级后自动解决」的隐含期待按此作废：§7 的 PR-3..PR-6 是**要我们主动去提**的上游改动，
不是等得来的。

### 8.3 PR-1..PR-6 的逐条状态标签

分支 `fleet-wp43-upstream` 已核到与 §1 记载逐项一致：基线 `9cb636c4`、HEAD `0c73d225`、
`git rev-list --count 9cb636c4..fleet-wp43-upstream` = **6**、`git diff --shortstat` = **13 files / +696 −31**。

| 项      | 状态标签                                  | 依据                                                                                                                                                                                                                                                                                                                                                               |
| ------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| PR-1    | **代码已备好（分支内）· 上游 0 · 未提交** | `d59434e7` + `4914227e`；对账见 §1.1                                                                                                                                                                                                                                                                                                                               |
| PR-2    | **代码已备好（分支内）· 上游 0 · 未提交** | `abdddcec` + `4a92c649`；对账见 §1.1                                                                                                                                                                                                                                                                                                                               |
| Issue-3 | **说明文档已备好 · 未提交**               | `53706793` + `0c73d225`，纯 `docs/reference/plugin-host-api-agent-usage-proposal.md`，无代码                                                                                                                                                                                                                                                                       |
| PR-3    | **登记未实现**                            | 对 6 个提交逐一 `git log --name-only` / `git show --stat`：PR-3 点名的 `runtime-worktree-terminal-provisioning.ts`、`worktree-first-surface.ts`、`plugin-opened-terminals.ts` 三个文件 `git ls-tree` 确认**都在树里存在**，却**没有任何一个提交动过**；上游同样未动（§8.2 末行）。要提就得先写宿主侧实现，或退一步以 issue 形式只描述缺口并引用 **#51924**（§8.4） |
| PR-4    | **登记未实现**                            | `4914227e` 的 `--stat` = 7 文件 / +304 −12，全在 workspace 生命周期一侧；**没有**「先关该 workspace 全部终端再删目录」的连带逻辑                                                                                                                                                                                                                                   |
| PR-5    | **登记未实现（本次未复核上游侧）**        | 核查范围是通道与 `workspace.remove`，`agent.status.changed` 的 `outcome` 填充未单独回查                                                                                                                                                                                                                                                                            |
| PR-6    | **登记未实现 · 上游 0**                   | 上游 main 的 `terminal.create` params 仍是 `{ workspaceId, title?, command? }`（`orca-host.d.ts`:189）——无 `argv`，也未暴露 shell 种类                                                                                                                                                                                                                             |

一句话给读者：**只有 PR-1 / PR-2 在分支里真的备好了代码（且上游一条都没有）**；PR-3 / PR-4 至今仍是「登记未实现」。

### 8.4 可作对账锚点的上游既有 issue（**非我方提交**）

| 编号       | 状态                                                                                                   | 标题（实抓原文）                                                                                                                         | 与我们的关系                                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **#51924** | open（T-95 抓到时看板为 Todo；03:56Z 本次 `issues/51924` 返回 `labels: []`），创建于 2026-11-28T18:31Z | "Retained worker terminals have no TTL/GC, and rows from a previous server incarnation cannot be released"                               | 与我们的终端残留属**同一问题类**。真提 PR-3 时应显式引用它，作为「上游已承认该问题类但尚无宿主侧回收实现」的锚点 |
| **#58636** | closed，`state_reason: not_planned`，创建于 2026-12-06T19:53Z                                          | "[Bug]: Abandoned agent-chat PTY sessions are never killed — leaked `zcode` agent trees pinned 9.1 GB of RAM（macOS desktop, v1.4.290）" | 上游承认过泄漏量级但**不打算在宿主侧修**——支撑 §8.2 的判定                                                       |

实抓时间 2026-12-09 03:56Z，命令 `curl https://api.github.com/repos/stablyai/orca/issues/<n>`（匿名 GET）；
上游当天仍在高频合入（T-95 记到 issues #61447 创建于 03:24Z），说明「上游没做」是最新状态而非仓库停滞。

### 8.5 还没核过的一面（如实登记）

- **未完成**：上游 main 相对 **12-07 快照的全量逐文件差异**。codeload tarball 两次都因带宽截断
  （T-95：`--max-time 460` → exit 28 / 22.3MB / ~50KB/s；本次：`--max-time 30` → exit 28 / 0.9MB），
  gzip 流不完整、无法解包比对；不完整的下载文件已从临时目录清理，未落进本仓库与 `D:/project/orca`。
- 定论因此改由**三路**支撑，而非全量 diff：① 上游 main **单文件直查**（§8.2 的类型文档与 chokepoint）、
  ② 上游 **issue/PR 搜索 + 按路径提交史**（0 results；12-01 后零动作）、③ 安装版 **`app.asar` 字符串**（0 命中）。
- **已核面覆盖任务点名的四个面**：plugin-host 方法面、类型文档 workspace 清单、workers chokepoint、
  PR-3 文件提交史。剩余不确定性集中在与 workspace 生命周期 / 终端回收无关的文件。

### 8.6 实时账：worktree / 分支累积数

| 指标                 | 2026-12-09 03:57Z（本次） | 2026-12-09（T-95 时点） | 命令                                                                          |
| -------------------- | ------------------------- | ----------------------- | ----------------------------------------------------------------------------- |
| worktree 条目        | **62**                    | 60                      | `git -C /d/project/orca-fleet-console worktree list \| wc -l`                 |
| `fleet-agent/*` 分支 | **60**                    | 58                      | `git -C /d/project/orca-fleet-console branch --list 'fleet-agent/*' \| wc -l` |

两个数**只增不减**（约 20 分钟 +2）：宿主侧没有 `workspace.remove`（§8.2）时，`fleet.cleanup` 关得掉终端、
删不掉 workspace 注册与目录。本次**只登记现状**——不提出、也不实现「在宿主终端里跑 `git worktree remove` 兜底」
这类方案：那条路会在宿主的 workspace 注册表里留下幽灵条目，且受 §7 PR-6 记录的 shell 方言问题影响。

### 8.7 本次核查改变了哪些判定

1. §0 的第一行前提（hosts 屏蔽）标注为已过期，「提不了」的原因从「没有网络通道」收敛为**没有凭据与可推的 remote**。
2. §8.2 判定：**等宿主升级解决 worktree 累积**不成立；回收口径固定为插件侧 D21 + 人工删目录。
3. §8.3 给 PR-1..PR-6 逐条状态标签，明确 **PR-3 / PR-4 = 登记未实现**（分支里并没有它们的代码）。
4. §8.4 记下上游既有 #51924 / #58636 两个可对账锚点及其状态与实抓时间。
5. §8.5 / §8.6 补上台账缺口：全量 diff 未核过的面、以及 worktree / 分支的实时计数口径。
6. §4 的「提之前必须先补的三件事」与 §5 的模板字段**不变**，仍然有效。
