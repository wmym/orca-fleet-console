# F-739 派单 brief：`fleet.recycle` 之后那个「只剩依赖壳」的目录，要么当场收掉，要么明确说清它不会自己消失

- 立单人：评审侧（Qoder Desktop 主会话），2026-12-13
- base：**必须从派发 prompt 首行给出的那个 commit 起**（就是主线 tip）
- 目标仓：`D:/project/orca-fleet-console`
- 体量：只动回收面对**残留壳目录**的处理。不动 `git worktree remove` 的调用、不动分支删除闸、不给任何面加「删这个路径」的入参。

## 1. 问题（评审侧现读 + 今天两次真机调用）

F-734 把 recycle 的入参闭集封好了，但**回收的账没收完**。今天 T-185 / T-186 两单都是这个形状：

1. **`recycled_dir_pending` 是终态，不是「等一下就好」。** 现读 `worker/surface/recycle.mjs:587-590`：
   `git worktree remove` 成功、分支 `-d` 删掉之后，代码只做 `exists(worktreePath)` 一个判断，
   然后打上 `recycled_dir_pending` / `directory:'pending'` 就返回——**这条面从来不删目录本身**。
2. **对同一个 taskId 再发一次也收不掉。** 今天实测（`fleet.recycle` apply，`taskId:'T-185'` 第二遍）：
   `disposition:'skip'`、`reason:'repo_unresolved'`、`candidates:0`。工作树已注销，行还在，
   但解析不到 repo 就进不了候选。**所以「pending」之后没有任何东西会回头收尾。**
3. **残留是什么。** 评审侧只读分类（先 check 再动手，脚本在仓库外）：每棵树 `链接 1011 / 实目录 75 /
   普通文件 0 / 认不出的类型 0`——**一个真实文件都没有**，全是 D72 那条依赖通道留下的壳。
   顶层 693 条链接里 **686 条落在全局 store `D:\.pnpm-store\v11\links\…`**，只有 7 条落主仓 `node_modules`。
   也就是说：**任何「跟着链接递归删」的写法，真正伤到的是所有工作树共用的那个 store**，
   比伤主仓更严重。这条是立单的核心风险，也是 §2 那道闸存在的唯一理由。
4. **它是累积的。** 现场数过：`C:/Users/Admin/orca/workspaces/orca-fleet-console/` 下 157…180 那些
   已回收任务的目录，顶层项都是 0 或 1（那 1 项就是 `node_modules`）。上一波 T-183/184 也是评审侧手工
   用 lstat 分派的 unlink-only 删除器清掉的（台账 §31.4）。**产品在把活儿推给评审人的手。**

## 2. 要做的事

### 2.1 一条 link-safe 的收尾器（新模块）

`worktree-deps.mjs` 是造壳的人（`:81` 起导出的 `DEP_LINK_REL` / `ensureWorktreeDependencyChannel`），
**拆壳的东西与它同源**。但 `worktree-deps.mjs` 实测 **700 / 额度 700，零余量**——加不进去。
所以新建 **`worker/host/deps-shell.mjs`**（额度自报新格），职责单一：

- 入口形如 `sweepDepsShell(root, { execFile? , limit? })` → `{ ok, removedLinks, removedDirs, refused, reason }`。
- **只按 `lstat` 分派，三件事，不许有第四件**：
  - `isSymbolicLink()` → `unlink` 链接**本身**，计数 `removedLinks`；**绝不 realpath 之后再操作目标**。
  - 真实目录 → 先递归子项，**子项清空后**才 `rmdir`；非空就留着并计 `refused`。
  - 既不是链接也不是目录（普通文件、认不出的 reparse）→ **立刻停手**，`ok:false`、`reason:'not_a_shell'`，
    已删的不回滚（壳本来就该没了），但**绝不再碰后续项**。
- **前置否决**（都在动手之前判，别删一半才发现）：`root` 不存在 → 直接 `ok:true, alreadyGone`；
  `root` 顶层项集合**必须**是 `{node_modules}`（用 `DEP_LINK_REL` 拼，别硬编码字符串），
  多一项（`.git`、任何源码）就 `reason:'not_a_shell'` 不删；条目总数超过 `limit` → `reason:'too_many'`。
- **不做**：不 `rimraf`、不 `execFile('rm')`、不 `fs.rm(..., {recursive:true})`（这三个都会穿链接）、
  不改权限、不动 `D:/.pnpm-store` 与主仓 `node_modules` 的任何东西。

### 2.2 把它接进回收（只接当场这一刀）

- 在 `recycle.mjs:587-590` 那个 `dirPresent` 分支里调用：apply 模式且 `exists(worktreePath)` 时，
  拿 `tasks.worktree_path` 的原值传进去（**路径只从任务记录来**——与
  `worker/host/worktree-salvage.mjs:11-14` 同一条纪律：绝不接受调用方给的路径，也不做拼接与回退猜测）。
- 收尾成功（目录不存在了）→ `outcome:'recycled'`、`directory:'removed'`；
  收尾被否决或失败 → **照旧** `recycled_dir_pending` / `directory:'pending'`，
  `detail` 里带上 `reason` 与两个计数。`RECYCLE_OUTCOMES`（`:122`）与 `directory` 枚举（`:133`）
  **一个值都不许多**——既有测试与观测面按这些字面量过滤，加枚举等于偷偷改契约。
- **dry-run 不许删任何东西**：干跑最多只报「这棵树是壳、可收尾」的判断（`disposition` 不变），
  这条要有一处测试正面钉住。
- Windows 上句柄没放导致 `EBUSY/EPERM` 是**常态**（这正是它当初 pending 的原因）：
  收尾失败**绝不许**把整次 recycle 变成 error，也不许重试成死循环（一次为限）。

### 2.3 现网调用方一个都不许破

`recycle` 的入参闭集 `RECYCLE_PARAM_KEYS`（`recycle.mjs:157`）**不许加键**——本件不需要新入参。
`fleet-protocol.mjs` 的 recycle 文档段（`:212` 起，写明「五个键」）要同步改成新行为（几个键仍是五个），
该文件实测 429 / 额度 450，够。**不许**为了这条再开一个新面或新 kind。

## 3. 测试矩阵（新建 `worker/host/deps-shell.test.mjs`，额度自报；recycle 侧新用例进 `recycle.test.mjs`）

`recycle.test.mjs` 实测 **1443 / 额度 1450，只剩 7 行**——接进回收那几条用例**优先放
`worker/surface/recycle.git.test.mjs`**（评审侧实测 222 行，`LINE_BUDGETS` 里没登记，吃默认测试档 600，
**有 ~378 行余量**；它就是走真 git 的那条测试线，回收结局断言天然属于它）。
真放不下才往 `deps-shell.test.mjs` 里用假 runtime 打，**不许抬既有额度**；若你新登记 `recycle.git.test.mjs`
这一格，额度必须**严于**默认档并写明取整依据。

必测，且**第一条是本单的命门**：

1. **穿链接防御**：临时造一棵 `A/link -> B/target`，`B/target/keep.txt` 里写哨兵内容；
   对 A 跑收尾器，断言 `A` 空/没了，**且 `B/target/keep.txt` 仍然存在、内容逐字未变**。
   这条要能在「有人改成 `fs.rm(recursive)`」时变红——所以断言必须是**目标文件还在**，不是「没抛异常」。
2. 非壳否决：顶层多一个 `.git` 文件或任意源码文件 → `refused`/`ok:false` 且**什么都没删**。
3. 普通文件否决：壳里塞一个真文件 → `reason:'not_a_shell'`，停在它面前。
4. 幂等：目录本来不存在 → `ok:true`、不抛。
5. 计数正确性：链 N 条 + 空目录 M 个的构造树，断言 `removedLinks === N`、`removedDirs === M`（不是大概）。
6. 回收侧集成：apply 且工作树是壳 → `outcome:'recycled'`；收尾器返回否决 → `recycled_dir_pending`
   且 `detail` 带 reason；**dry-run 两种情况都不许发生任何删除**。

## 4. 门禁与体积（命令写死，别自己发明）

- 全量套件：cwd `plugins/fleet-console`，绝对入口
  `node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run`（基线 60 文件 / **2257** 测试）。
  **只认这条命令自己的退出码**，不许 `... | tail`。
- lint：仓库根 `node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console`
  （基线 120 文件 / 0 error / 2 条既有 warning）。
- 格式：工作树里 `oxfmt --check` 对 `plugins/**` 天然假红（主仓 `core.autocrlf=true`）。
  判据是「blob 以 LF 落到放着 `.oxfmtrc.json` 的临时目录 + **绝对路径**调 oxfmt」。
  临时目录一律在仓库外（`%LOCALAPPDATA%/Temp/…`）。
- 额度：`worktree-deps.mjs` 700/700 **零余量，不许动**；`recycle.mjs` 885/900、`recycle.test.mjs` 1443/1450
  是硬约束，接不进去就**把逻辑留在新模块里**，别挤。新格 `worker/host/deps-shell.mjs` /
  `.test.mjs` 按落库实测向上取整到 50 自报，并登记进 `editor/size-budget.test.ts` 的 `LINE_BUDGETS`。
- 测试里的临时目录**必须**落在 `os.tmpdir()` 下并自清理；不许写到主仓 `node_modules` 或 `D:/.pnpm-store`。

## 5. 纪律

- **这一单不允许「顺手把历史残留也清了」**：157…180 那 11 个存量壳目录**一个都不许碰**，
  本件只保证「以后不再产生」。清存量是另一单（要先解决 `repo_unresolved` 怎么拿到路径）。
- 零改动清单：`RECYCLE_PARAM_KEYS` 的键集、`RECYCLE_OUTCOMES` 与 `directory` 的枚举值、
  `git worktree remove` / `branch -d` 两处调用、`worktree-deps.mjs`、`worker/main.mjs` 的 handler 接线。
- 不许改 git config、不许在主仓 `node_modules` 里建/删任何东西、不许跑 `pnpm install|exec|run`。
- 提交分段：新模块（§2.1）一笔、接线（§2.2）一笔、文档（§2.3）一笔、测试（§3）一笔。

## 6. 交付报告必须回答

1. 你造的「穿链接防御」用例，在**故意把收尾器改成 `fs.rm(..., {recursive:true})`** 之后是不是真的红？
   贴那一刀的退出码与红用例名。（这是本单唯一不可省略的反向取证。）
2. 收尾失败（EBUSY/EPERM）时 recycle 的返回体长什么样？贴实测 JSON，别写设计意图。
3. `recycle.mjs` 与 `recycle.test.mjs` 的搬前/搬后实测行数；新格额度各是多少。
4. 为什么路径只从 `tasks.worktree_path` 来是必要的——给一个「如果允许调用方传路径」会被滥用的具体形状。
5. 干跑不发生删除这条，你用什么断言钉的（贴断言原文）。
