# F-728 · 回收工作树会把主仓 node_modules 的包链接一起废掉（依赖经过工作树的绝对路径）

状态：**第 1 轮已落地（看得见 + 拦住）**，§3.3 的派发文案一句留在评审侧——撞 D58 尺寸阶梯用例，见 §6.3。
立项基线 tip `5568e779`。真机首发于 2026-12-13 09:2xZ，T-174 合入 `e0f90337`
后按标准流程回收，随后主仓 `git commit` 直接被 husky 拦下。

## 1. 现象与实测证据（都在本机现读，不是推断）

回收 T-174 的目录之后，主线仓库根执行任何走 `node_modules` 的命令开始报 `MODULE_NOT_FOUND`：

```
Error: Cannot find module 'D:\project\orca-fleet-console\node_modules\lint-staged\bin\lint-staged.js'
husky - pre-commit script failed (code 1)
```

现读脚本 `%LOCALAPPDATA%/Temp/fleet-review/f726/probe-nm.mjs` 与 `fix-nm-links.mjs` 量到的尺数：

- 主仓 `node_modules` 的顶层与 scoped 目录里，共 **170 条包链接**的 target 写成了
  `C:\Users\Admin\orca\workspaces\orca-fleet-console\agent-T-174\node_modules\.pnpm\<pkg>\node_modules\<pkg>`
  ——**经过那个工作树**，而不是主仓自己的路径。
- 工作树目录一删（先 `cmd //c rmdir <wt>\node_modules` 断 junction，再 `Remove-Item -LiteralPath -Recurse`），
  这 **170 条全部悬空**。`fs.readdirSync(node_modules).length` 由 761 → 756。
- 其中 **5 条**（含 `vitest`、`ws`）连手工重建 junction 都失败，`cmd mklink /J` 报「命令语法不正确」
  （目标串过长），当时插件套件根本跑不起来。
- 修复：仓库根 `pnpm install --offline --frozen-lockfile --ignore-scripts`（store 是热的，76.3s）→
  761 项、0 条经过工作树的链接、`vitest`/`ws`/`lint-staged` 全部可解析；修完重跑插件目录套件
  **59 文件 / 2160 例全绿**、仓库根 oxlint **118 files / 0 error / 2 warning**，与合入前逐字一致。

## 2. 成因（已定位到可核对的链路）

1. `worker/host/worktree-deps.mjs` 给每个 agent 工作树补依赖通道：在工作树目录下建一个
   **指向主仓 `node_modules` 的 junction**（win32 用 junction，`worktree-deps.mjs:19/:253/:263`）。
   该文件自己的头注释第 13 行就写着反向危险：「删一个错方向的 junction 会连主仓的 node_modules 一起带走」。
2. 子智能体在 junction 树里跑了 pnpm。T-174 的会话转录
   （`~/.qoder/projects/C--Users-Admin-orca-workspaces-orca-fleet-console-agent-T-174/3d93ad57-….jsonl`）
   里实测出现 `pnpm check:changed` 14 次、`pnpm tc:web` 2 次、`pnpm exec` / `pnpm run` 各 1 次。
3. pnpm 把工作树当成项目根，把链接**写进 junction 背后的主仓 `node_modules`**，而 target 串按
   **它当时看到的 cwd 路径**记录，于是主仓的包链接从此经过那条一次性工作树路径。
4. `worktree.deps` 审计（本次 id=5543，`state:"linked"`、`via:"junction"`、
   `reason:"channel_created_probe_visible"`）与 `fleet.recycle` 的回收判据都不看这件事——
   回收只判「分支已并入 + 树干净」，然后放心删目录，依赖图就在删的那一刻碎掉。

`worktree-deps.mjs:26-27` 已经记下「junction 树里 `pnpm test` / `pnpm check:changed` 会在 pnpm 自己的
生命周期上撞」，但它记的**后果是命令失败**。真实后果重得多：**污染落在主仓、发作在回收之后**，
而且现场（工作树）早就没了，事后极难归因。本轮把这条后果补上并加闸。

## 3. 需求（第 1 轮 = 看得见 + 拦住，不改依赖）

### 3.1 只读扫描器

`worker/host/worktree-deps.mjs` 新增导出 `scanDepsLinksViaWorktree(mainModulesDir, worktreeDir)`：

- 返回 `{ total, viaWorktree, dangling, samples: string[] }`——`viaWorktree` 是 target 里含
  「该工作树的 `node_modules` 前缀」的链接条数，`dangling` 是其中当前已解析不到的条数。
- 纯读：只 `readdirSync` / `readlinkSync` / `existsSync`，**不写、不删、不建**任何链接。
- **不抛错**：目录不存在、权限、单条 `readlink` 失败都要吞进 `samples` 之外的计数里如实报，
  保持该文件既有的「本函数不抛错……这是调用方敢把它接进派发链的前提」（`:168`）。
- 跨平台：win32 与非 win32 都要能判（`worktree-deps.mjs:253` 定 `linkType`，win32 = junction、
  POSIX = `'dir'` symlink，见头注释第 19-20 行），同一套 target 形状判定要走得通。

### 3.2 回收前的闸门

`worker/surface/recycle.mjs` 在**决定删工作树目录之前**（`execute()` 里 `git worktree remove` 起 command
之前，见 `:495-526`）跑 §3.1。两个入参现成：主仓取 `topology.mainPath`（`:497` 已在用它）、
工作树取 `item.worktreePath`；`mainModulesDir = path.join(topology.mainPath, 'node_modules')`。
字段一律用**现有枚举词汇**，别造新形状：

- `viaWorktree === 0` → 行为与现在**逐字一致**（含 `recycled_dir_pending` 那套返回体，别改字段名）。
- `viaWorktree > 0` → **一条写命令都不发**（不 `git worktree remove`、不 `git branch -d`），返回体按现读契约落：
  - `item.outcome = 'deps_via_worktree'`——新值**追加**进 `RECYCLE_OUTCOMES`（`:102-110`）末尾；
  - `item.directory = 'present'`——`RECYCLE_DIRECTORY_STATES`（`:113-119`）已有的值，
    **不要**写 `'kept'` 这种不在枚举里的新串；
  - `item.detail`（`:397` 既有字段）写处置口径：`viaWorktree=<n> dangling=<m>；主仓根跑
    pnpm install --offline --frozen-lockfile --ignore-scripts 重接链接后再回收`。
    **顶层没有 `message` 字段，别为这条新开一个**；
  - `totals` 新增 `depsViaWorktree` 一项（`:599-610`），**不复用 `dirPending`**——那是「元数据已删、目录待清」，
    与本闸门的「什么都没删」是两件事，混在一起读数就废了；
  - 新审计 kind `recycle.deps_via_worktree` 加进 `RECYCLE_AUDIT_KINDS`（`:122-127`），detail 带
    `taskId`、`count`、`dangling`、前若干条样本路径。
  绝不在插件里自动改主仓 `node_modules`——那是用户环境的写操作，只能报给操作者。
- 闸门本身不许把回收变成硬失败：`apply:true` 时仍返回 `ok:true`（`:590`），只是少删一个目录并留证词。
  判据要能被人看见，不能靠 raise。

### 3.3 派发侧口径

`worktree-deps.mjs` 的头注释（`:26-27`）与 `docs/` 里把「junction 树里禁跑 pnpm」从「会撞生命周期」订正成
「**会把主仓链接写坏、回收后主仓依赖图悬空**」，并给出正确跑法（`node <主仓>/node_modules/vitest/vitest.mjs run`）。

派发 prompt 的护栏文案带上同一句禁令，但**改的地方不是 `orca-runner.mjs`**：收尾指令的文本单点定义在
`worker/hooks/fleet-hooks.mjs:39` 的 `FLEET_WRAP_UP_DIRECTIVE`，`orca-runner.mjs:74` 只是 import 它
（`:408` 拼一次）。现读依据：`orca-runner.test.mjs` / `fleet-scheduler.test.mjs` 里 17/19 处断言都拿
**导入的常量本身**比，没有逐字硬编码正文，所以改文本不动这两个文件。加进去的话要短（一句话即可）——
这条指令是**每个任务 prompt 的尾部**，宿主 `workspace.create` 的 prompt 有 4096 字符硬上限
（D58，`HOST_WORKSPACE_PROMPT_MAX`），文本变长会挤掉简报预算。若因此撞到尺寸阶梯降级相关的用例，
**停下报告**，不要靠放宽 `WRAP_UP_PROMPT_MAX_LENGTH`（`orca-runner.mjs:371`）或 `FLEET_PROMPT_MAX_BYTES`
（`fleet-hooks.mjs:42`）让闸变绿。

## 4. 验收

1. 单测（**既有** `worker/host/worktree-deps.test.mjs`（现读 386 行）里补，沿用该文件的夹具风格）：
   (a) 干净树 → `viaWorktree:0`、`dangling:0`，回收返回体与现网逐字同形；
   (b) 造 2 条经过工作树的链接（其中 1 条指向不存在的目标）→ 计数 2 / 悬空 1，
   `outcome:'deps_via_worktree'` + `directory:'present'`，落一条 `recycle.deps_via_worktree`，
   且**一条写命令都不发**（断言 git 写命令调用次数为 0，沿用该测试文件既有的 fake-git 夹具口径）；
   (c) `node_modules` 目录根本不存在 → 不抛错，计数 0 并在 `samples` 里点名原因。
   夹具用临时目录，禁止碰真库、禁止在测试里建真 junction（用 `fs.symlinkSync` 造普通符号链接即可，
   判据读的是 target 字符串）。
2. 回收路径的既有用例（`worker/surface/recycle.test.mjs`，含 `:940-967` 那条 scope 护栏用例）**一条不改、
   全绿**——本单不许动 scope 判据。
3. 真机对账（评审侧做，不在本单范围）：拿一个已被回收污染过的现场跑 `scanDepsLinksViaWorktree`，
   确认计数与本文 §1 的尺数形状一致（>0 且 dangling == viaWorktree）。
4. 门禁：插件目录 `node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run` 全绿
   （基线以**你开工时主线 tip 的实测**为准，现读现取）；仓库根
   `node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console`
   保持 **0 error / 2 warning**（那两条是既有 `fleet-hooks` ↔ `orca-runner` import cycle）。
5. **本单自己也不许在插件目录跑 pnpm**（讽刺但真实：这条链路的用户就是它要防的行为）。
   需要装依赖就停下报告，归评审侧。
6. 临时脚手架写到仓库外。分段提交、禁 `git add -A`、禁 `--no-verify`、不 push。

## 5. 边界与留白

- 只动（现读都存在，除新建项）：`worker/host/worktree-deps.mjs`（276 行）、
  `worker/host/worktree-deps.test.mjs`（386 行，**既有**）、`worker/surface/recycle.mjs`（812 行）、
  `worker/surface/recycle.test.mjs`（1160 行）与 `worker/surface/recycle.git.test.mjs`——后两个测试文件
  只准**新增**用例；`worker/hooks/fleet-hooks.mjs` 只准改 `FLEET_WRAP_UP_DIRECTIVE`（`:39`）那一句文案；
  相关 docs。**不碰 `editor/**`**——同仓另一单（F-726 第 5 轮）正在里面搬家。
- 不做：自动重接链接、自动 `pnpm install`、改 junction 建链方向、改回收的 scope 判据。返回体只准
  **新增**枚举值与 `totals` 键（`RECYCLE_OUTCOMES` / `RECYCLE_AUDIT_KINDS` / `totals.depsViaWorktree`），
  既有字段名与语义一个不动。第 2 轮候选是「把依赖通道从 junction 换成只读 `--virtual-store-dir` 指路」，
  那要先量 pnpm 12 在本仓的 `virtualStoreDir`（实测 `D:\.pnpm-store\v11\links`，
  `virtualStoreDirMaxLength: 60`）与工作树可见性之间的关系，别在本单顺手做。

## 6. 第 1 轮落地记录（agent 侧，base tip `cca93cfc`）

订正后的口径（本文 §2/§3.3 与 `worktree-deps.mjs` 头注释 `:26-34` 同步）：**在依赖通道（junction /
symlink）树里跑 pnpm 不是「会撞自己的生命周期」，而是会写坏主仓**——pnpm 把工作树当项目根，把包链接
写进 junction 背后的主仓 `node_modules`，target 记成经过那棵一次性工作树的路径；回收删树的瞬间主仓
依赖图悬空。因此在 agent 工作树里跑套件的唯一口径是
`node <主仓>/node_modules/vitest/vitest.mjs run`，一律不经过 pnpm 生命周期；`pnpm install` /
`pnpm exec` / `pnpm test` / `pnpm check:changed` 都不在派发的 agent 侧执行。

### 6.1 落点

- `worker/host/worktree-deps.mjs`：新增导出 `scanDepsLinksViaWorktree(mainModulesDir, worktreeDir, options?)`
  与 `DEP_SCAN_SAMPLE_MAX = 8`。判据读 target **字符串**（`<worktree>/node_modules` 的**路径段**前缀，
  相对 target 先按链接所在目录展开），不读 lstat 的链接类型；覆盖顶层 + scoped 一层，不钻 `.pnpm` /
  `.bin`。只用 `readdirSync` / `readlinkSync` / `existsSync` 三个只读 API，任何失败换成计数与
  `samples` 里的一行原因，不抛穿。
- `worker/surface/recycle.mjs`：闸门落在 `execute()` 里拓扑复核之后、`git worktree remove` 起 command
  之前（`viaWorktree > 0` 直接 `return item`）。`RECYCLE_OUTCOMES` 末尾追加 `deps_via_worktree`；
  `RECYCLE_AUDIT_KINDS.depsViaWorktree = 'recycle.deps_via_worktree'`（闸门条**不占** `recycle.apply`
  行——什么都没删，混进 apply 会让账目读成「删过了」）；`totals` 新增 `depsViaWorktree` 一列，
  不复用 `dirPending`；处置口径落既有 `item.detail`，`directory` 用枚举里的 `'present'`。
  干跑不跑扫描器（`execute()` 不被调），也不假装查过依赖。
- 现读复量的偏差（不改动需求，只记位点）：§3.2 指的 `:495-526` 是 EOL 补档注释段，真正的首个写命令
  在 `:488-492` 起、`runGit('worktree remove')` 在 `:528`；§5 的行数比现读少 1（`recycle.mjs` 813、
  `recycle.test.mjs` 1159 + 尾行）。

### 6.2 用例（全部新增，既有用例一条未改）

`worktree-deps.test.mjs` +6 例（§4.1 的 a/c 档与判据边界）：真临时目录里造链接，(a) 三条都不经过
工作树 ⇒ `total 3 / viaWorktree 0 / samples []`；(b) 2 条经过、其中 1 条目标已没 ⇒ `2 / 1` 且样本
点名这两条；(c) `node_modules` 不存在 ⇒ 不抛错、计数全 0、`samples[0]` 含 `main_modules_enoent`；
单条 `readlink` 抛 EPERM ⇒ 吞进样本、别的照计数、`used` 集合就是那三个只读 API；同一份大小写混排
target 在 `win32` 判 1 条、`linux` 判 0 条；(d) 相对 target 按展开后判——`../../wt/agent-T-9/...`
算进本树，`../../store/...` 不算，`agent-T-90` 的链接不算经过 `agent-T-9`（前缀邻居误伤会让一棵
干净树永远回收不掉）。

`recycle.test.mjs` +5 例（§4.1 的 b 档与放行档）：现场用真临时目录（扫描器读 fs，桩演不出 target 串），
只造普通符号链接，不建真 junction。① `viaWorktree 0` ⇒ 条目 `toEqual` 逐字对拍、`totals` 逐字对拍，
并断言「新增的键只有 `depsViaWorktree`」；② `viaWorktree 2 / dangling 1` ⇒ `ok:true`、
`git.writes()` 为空、`outcome/dir/detail` 三口径、`totals.depsViaWorktree 1`、恰好一条
`recycle.deps_via_worktree` 审计（`{taskId, count, dangling, samples}`）且**没有** `recycle.apply`；
③ 主仓没有 `node_modules` ⇒ 两条写命令照发，闸门不误伤；④ 兄弟工作树的链接不算到这棵头上；
⑤ 干跑仍是 `dry_run` + `unchecked`、`detail` 为 `null`。

### 6.3 §3.3 的派发文案：量到了护栏，停在这里

`FLEET_WRAP_UP_DIRECTIVE` 现读长度 **161** 字符。加一句 F-728 禁令（147 字符）后总长 **308**，而
`worker/host/orca-runner.test.mjs` 的 D58 阶梯用例把正文长度按 161 算死成字面量——实测撞红两条
（本单不动该文件，也不放宽 `WRAP_UP_PROMPT_MAX_LENGTH` / `FLEET_PROMPT_MAX_BYTES`）：

- `阶梯 2：wrap 后 4100 → …` 断言 `rawLength: 3939`（= `4096 - 161 + 4`），指令变 308 后实测 **3792**；
- `阶梯 4：正文远超下限 → fail-fast …` 同源断言。

留给评审侧二选一：把这两条的期望改成 `LIMIT - DIRECTIVE_LEN + 4` 现算（阶梯 1 已是现算口径，改完
整族自洽），或把禁令压到不改变正文安全线的长度并同步那两个字面量。禁令内容本身已经在
`worktree-deps.mjs` 头注释与本文 §6 里，派发文案不是唯一载体。

### 6.4 实测与发现但没做的事

- 套件：`node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run` 在 `plugins/fleet-console`
  **43 文件 / 1651 例全绿**（开工基线同一命令同一机位为 43 / 1640，差值即本单新增 11 例）；另有
  16 个 TS 套件在 agent 工作树里根本加载不起来（`tsconfig` 继承 `@electron-toolkit/tsconfig` 需要主仓
  `node_modules` 可见），基线同样红，与本单无关。oxlint（仓库根 config，118 files）
  **0 error / 0 warning**——本文 §1 记的「2 warning（fleet-hooks ↔ orca-runner import cycle）」这次
  没复现，口径差异留给评审侧对齐。
- 事故现场形状（§4.3 的先导证据，评审侧仍应在真库对账一次）：真临时目录造 4 条链接（1 条指向 store、
  2 条经过工作树、1 条 scoped 且悬空），工作树在位时 `scanDepsLinksViaWorktree` 报
  `total 4 / viaWorktree 3 / dangling 2`；删掉工作树目录后同一主仓报 **`viaWorktree 3 / dangling 3`**
  ——即 `dangling === viaWorktree`，与 §1 的 170 条形状一致。
- 环境事实（不在本单范围，但挡住所有后续派单的度量）：本机 D72 依赖通道当前对**新派发的每一棵**工作树
  都是坏的——fleet.db 审计 5770 / 5775 记 `channel_created_probe_missing`、`depsReady:false`，而事故前的
  T-174 是 `linked`。根因是 §1 那次 `pnpm install --offline` 修复把 store 链接改成了**相对** target，
  穿过 junction 时 Windows 按字面路径解析相对串，于是树里看不见依赖。可行的修法是在宿主侧补一条
  store 别名（`mklink /J C:\Users\Admin\orca\workspaces\.pnpm-store D:\.pnpm-store`）；那是共享环境上
  的写操作，且落在我这棵工作树之外，**没有执行**。
- 没做的事：闸门条仍占 `limit` 的一个执行名额（`executed += 1` 在 `execute()` 之前，改了要动 limit
  语义）；扫描器不覆盖 `.pnpm` / `.bin` 内部与 `.pnpm` 里的真实目录；`shared/fleet-protocol.mjs` 里
  `fleet.recycle` 的返回体说明未列新键（协议面不在本单边界内）；不做自动重接、不自动 `pnpm install`。

