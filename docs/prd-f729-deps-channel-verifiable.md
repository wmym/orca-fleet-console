# F-729 · 依赖通道要「验到包内文件」并在探不到时补救（第 1 轮）

立项侧：评审（Qoder Desktop 主会话）。base = 本文件落库那一笔。开工前先现读复核本稿每个行号，
发现位差**照现读做并在报告里点名**（历史上 brief 错过 4 次，最近一次见台账 §23）。

## 1. 真机起因（这些数我已经量过，你不必重做，但可以用来自证前提）

- 生产库 `audit` 里 kind=`worktree.deps`：`#5770`（T-175，2026-12-13T09:38:23Z）与 `#5775`
  （T-176，09:38:32Z）是 **12-09 以来首次 `depsReady:false`**，两条都记
  `state:"linked" via:"junction" reason:"channel_created_probe_missing"`。而 `#4170`…`#5543`
  连续 22 单（T-153→T-174）全是 `channel_created_probe_visible` / `depsReady:true`。
- 转折点只夹着一件事：08:56Z 之后、09:38Z 之前，我在仓库根跑过
  `pnpm install --offline --frozen-lockfile --ignore-scripts`（修 §22 那条 170 链接悬空事故）。
  也就是说主仓 `node_modules` 的**内部形状**变了，而"指向它的 junction 能不能透出依赖"跟着变了。
- 现网对拍（同机同命令）：
  - junction 树：`require.resolve('vitest/config')` → `MODULE_NOT_FOUND`；
    `fs.existsSync('<link>/vitest/package.json')` → **false**。
  - 一棵 `node_modules` 是**实目录**的树（T-175 收尾时）：同一命令 → OK，全套件跑得动。
  - 主仓自身：770 项、`vitest/package.json` 可达（`vitest` 是真符号链接，落
    `D:\.pnpm-store\v11\links\@\vitest\5.1.0\<64位hash>\node_modules\vitest`）。
- 直接后果**不是**"环境不便"：插件 60 个测试文件 = 43 `.mjs` + 10 `.ts` + 7 `.test.tsx`，
  junction 树里只有 `.mjs` 那半跑得起来。T-176 因此自报"套件 43 文件 / 1651 例全绿"——那是它
  真跑过的全部范围，而 `editor/size-budget.test.ts` 体积闸住在 `.ts` 那半，它造的体积超限
  在它自己那边**结构性看不见**（合并后由主线套件红给我看，见台账 §23）。
- **R1-a 现测（比上一条更硬，且把上一条打折）**：在 T-177 的 junction 树里，
  `require.resolve('vitest')`、`'vitest/config'`、`'react'` **全部** MODULE_NOT_FOUND，
  `vitest run worker/host/worktree-deps.test.mjs` 在加载 `vitest.config.ts` 时就 exit 1——
  所以"`.mjs` 那半跑得起来"在纯 junction 下也不成立。T-176 能报 43 文件，说明它跑测试那一刻
  通道已不是纯 junction，这跟边界 5（T-175 的 `node_modules` 晚 7.5 分钟变实目录）是**同一个
  "谁补的"问题**，请一并查、一并照实写。
- **R1-c 再把 R1-a 这一条打折（我错了，别按它去查）**：上面"说明它跑测试那一刻通道已不是纯 junction"
  **推不出**。同机最小复现：一棵 `node_modules` 就是**坏掉的跨卷整目录 junction** 的临时树
  （`existsSync('<j>/vitest/package.json')` 当场 false），用
  `node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run --config ./vitest.config.mjs`
  （替身 config 不 import `vitest/config`，用例只 import `vitest` 与 node 内置）→ **EXIT=0 全绿**。
  即：按绝对路径起 `vitest.mjs` 时 vitest 自己的模块图从脚本 realpath 往上解析，跟工作树通道无关，
  **只有套件自己的 import 才需要通道**。所以 exit 1 的是**仓库自带 `vitest.config.ts`** 那条路
  （它 `import … from 'vitest/config'`），而"`.mjs` 那半跑得动"在我原稿 §3 里是对的。
  由此本轮口径钉死：**`depsReady:false` = 经通道的模块解析不通**（包内子路径、`.ts`/`.tsx` 要的
  `@electron-toolkit/tsconfig`、`@testing-library/react` 那类断掉），**不等于**"这棵树跑不了任何测试"。
  边界 5 里"T-176 那一刻谁补的通道"因此**不是必答问题**（它可能压根没被补）；T-175 变实目录那条我已
  自查出答案——是我 09:45:51Z 手工跑的 `mk-deps-shim.cjs`，见台账 §25，你不必再查。
- **根因（同机仓库外临时树对拍实测，A/B 各一遍）**：主仓顶层包链接的**目标是相对写法**
  （`node_modules/vitest -> ..\..\..\.pnpm-store\v11\links\@\vitest\5.1.0\<hash>\node_modules\vitest`；
  上一波 `prd-f728-deps-links-via-worktree.md:204` 已记过同一根因，我这边是 A/B 复现，不是新发现）。
  经整目录 junction 进入时相对目标按"所见路径"解析，落到工作区上层那个不存在的 `.pnpm-store`，于是
  `readdir` 透得出 770 项、而任何嵌套解析都失败（`existsSync('<link>/vitest/package.json')` = false）。
  摘掉挂载点整目录链接、改建实目录 + **绝对实路径**逐包链接（770 顶层条目 → 1009 条链接）之后，
  `vitest` / `vitest/config` / `react` 全部解析 OK 且 `vitest/package.json` 可达；摘链接那一步对主仓
  无损（主仓仍 770 项、链接目标原样）。这就是 §2.2 补救形状的依据。
- **R1-c（本稿落库后我又做了一遍 A/B，给上一条补一条必要条件；你若已自己量到同一结论，以你的现读为准）**：
  "相对 target + 整目录 junction"要**再加"跨卷"才坏**。同机：`C:\…临时树\node_modules` → 主仓 `D:`
  的 junction，`<j>/vitest` 与 `<j>/vitest/package.json` **都 false**；把同样的 junction 建在 **D: 上**
  （同卷），两者**都 true**。原因还是那句锚定——同卷时"所见路径"锚出来正是真 store（`D:\.pnpm-store`
  存在），跨卷才锚到不存在的 `C:\…\.pnpm-store`。**这不动摇 §2.2 的补救形状**（绝对实路径逐包链接在
  两种卷布局下都好），但它有两点操作含义：① 你的守卫用例**别把"跨卷"当成唯一失败条件写死**，判据要落在
  "target 是不是绝对实路径 + 包内文件是不是可达"上；② 同卷环境里纯 junction 是**真好**，所以
  `via`/`reason` 里出现 `junction` 不构成缺陷证据。另记一个同机反差：`fs.realpathSync('<j>/vitest')`
  能返回 `D:\.pnpm-store\…`，而 `fs.existsSync('<j>/vitest')` = false——**能 realpath ≠ 能 stat**，
  探针必须站在使用者解析的那一侧（正是 2.1 深探针的立场）。
  账在 `FLEET-CONSOLE-PRD-FIX-TREE.md` §25（含 `via` 六条全写 junction、边界 5 的答案是我
  `mk-deps-shim.cjs` mtime 09:45:51Z、以及我 R1-a 那句"通道必已被补过"被 EXIT=0 复现推翻）。

## 2. 本轮只做两件事

### 2.1 探针加深：探「包内文件」，不是探「包目录在不在」

`worker/host/worktree-deps.mjs` 现状（现读 400 行）：`DEP_PROBE_PACKAGE = 'vitest'` 在 `:58`，
探针函数 `probePackageVisible(fs, linkPath, probePackage)` 在 `:141`，内部 `fs.stat(join(linkPath,
probePackage))`——**它 stat 的是目录**。三个调用点在 `:220`（链回自己的只读探测）、`:250`
（挂载点已有东西）、`:274`（本次建链之后）。

改法：新增导出常量 `DEP_PROBE_PACKAGE_FILE = 'vitest/package.json'`，探针改为探**包内那个文件**
（保留 `DEP_PROBE_PACKAGE` 不动，它是"探哪个包"的人读口径；新常量是"探包里哪个文件"）。判据语义不变：
任何异常都算探不到。**理由**：真机的 MODULE_NOT_FOUND 恰好落在包内子路径上，而目录 stat 会绿——
这正是文件头 `:56` 自己声明要防的"半截安装"，现在的尺子量不到。

**R1-a 修正上面这条理由**（我原稿写错了，别让报告建在它上面）：这起事故里**浅探针自己也报红**——
`#5770`/`#5775` 的 `channel_created_probe_missing` 就是浅探针给的结论（相对目标连包目录这一层 stat
都过不去）。所以"目录 stat 会绿而包内文件探不到"在**本事故中没有发生**；深探针的价值是另一类形状
（包目录可达、包内文件缺的半截安装），不是本事故的检出手段。检出本事故靠的是 §2.2 的补救。

不要在本轮做 `require.resolve` 子路径导出解析（那要 spawn node，是第二档）。

### 2.2 探不到就补救：逐包链接，**只准往工作树写**

`:263` 的 `const linkType = platform === 'win32' ? 'junction' : 'dir'` 建一条整目录链接，`:274` 探，
`:278` 无论探没探到都报 `state:'linked'`（`via` 按平台写死，见 `:150-153` 的注释——它本来就自认
"只供人读、不参与判读"）。于是"建链成功"与"链能用"在 launch 返回值和 `worktree.deps` 审计里
长得一模一样（§1 的两条 `probe_missing` 就是唯一线索，且没有任何后续动作）。

改法（**R1-a 修订**，本稿落库后我在真机量过；原稿那句"在工作树 `node_modules` 下为每个条目建同名链接"
是错的——那时那个路径**本身就是**整目录链接，往它下面写就是往主仓写，正是边界 1 禁的反向写。已派出的
T-177 若按本稿字面做，一律以本修订为准）：当整目录链接建好后探针（按 2.1 的深探针）**探不到**时，就地
退一档补救，顺序是——

1. 把挂载点那条整目录链接**摘掉**（win32 `rmdir` 只删重解析点，非 win32 `unlink`）。这一步的对象是
   工作树自己的挂载点路径，不是主仓任何路径。
2. 在工作树挂载点建**实目录**。
3. 遍历主仓 `node_modules` 的**顶层条目**，逐条建链接，**目标必须是绝对实路径**（`fs.realpathSync`
   的返回），`@scope/name` 先建实子目录再逐子包链接，`.pnpm` / `.bin` / `.modules.yaml` 这类非包条目
   不链接（目录条目 → junction/symlink，非目录条目按原样跳过或复制由你定，但**必须在报告里点名你选了
   哪种**）。

补救后再探一次并把结论照实写进 `depChannel`（`via` 可以出现新值如 `'per-package'`；`via` 不参与判读，
随便加）。**照抄主仓链接的相对目标等于没修**（原因见 §1 末条）。

**R1-b（真机撞上的形状，务必读）**：补救做**一半**是看不见——T-177 第一版逐包链接把顶层非 scoped 包
做对了（687 条绝对 target，686 条 `package.json` 可达），但 **318 条 scoped 子包照抄了主仓的相对
target**（`\..\..\..\..\.pnpm-store\...`），从工作树往上四级落到 `…\workspaces\.pnpm-store`（不存在），
**只有 4 条可达**。而 `vitest/package.json` 已经可达 ⇒ 深探针翻成 `visible`、`depsReady:true`，可
`@electron-toolkit/tsconfig`（`tsconfig extends`）与 `@testing-library/react`（`.tsx` 套件）仍然悬空，
`.ts`/`.tsx` 那 16–17 个文件照样跑不动——**"探针变 visible"在部分补救下是必要不充分**，而体积闸正是住在
那半里（台账 §23）。所以本单还要一条**补救后置不变量**：建完链接后，对建出的链接做抽样/全量校验，
**凡 readlink 目标是相对写法就当场判补救未成功**（照实写进 `depChannel.reason`，别只报 `linked`）。
判据要落在"我建出的链接"上，不是落在主仓那些链接上——主仓的相对 target 是既成事实，不是本单的失败。

硬边界，一条都不能越：

1. **绝不对主仓 `node_modules` 发任何写操作**。补救写的全在工作树挂载点之下。必须有一条守卫用例把
   这件事钉死：用注入的假 fs 记录所有写调用，断言集合里的每个路径都以工作树 `node_modules` 开头。
   这条是本轮的命门——§22 那次事故（主仓 170 条链接经过一次性工作树、回收即悬空）**正是反向的写**。
2. 不新增 `DEP_CHANNEL_STATES`（`:70` 四态闭集不动），补救只是 `linked` 内部的形状差异。
3. 不改派发语义：`depsReady:false` 仍然照常派下去（阻断/降级属 scheduler 口径，另单议），本轮只让
   结论更真、并多一条自愈路径。
4. 不碰 `recycle.mjs`、不碰 `scanDepsLinksViaWorktree`（上一轮的闸门，`#5821`/`#5823` 已真机跑过
   并正确记 `recycled_dir_pending`）。
5. 顶多顺带答疑：T-175 的 `node_modules` 在 09:45:55Z 变成**实目录**（birthtime），比它自己的
   `#5770`（09:38:23Z，`probe_missing`）晚 7.5 分钟。查清是谁把它补成实目录的（候选：F-1 的
   `create_worktree` 残留兜底、宿主 workspace 依赖预置、worker 重启补链）。**R1-a 追加同一问**：
   T-176 自报"43 文件全绿"，而纯 junction 连 vitest 都起不来（见 §1 末两条）——说明它跑测试那一刻
   通道已被补过，跟上面是**同一个"谁补的"问题**，两条一起答。**查不到就照实说查不到**，
   写进报告与文件头注释，不许编机制。

## 3. 守卫与验收

- 既有用例**零改动**（`worktree-deps.test.mjs` 现 588 行 / 26 条 `it(`，是 `.mjs`；**R1-a**：补救生效
  之前它在你的树里跑不起来，生效后应当能跑）。只准新增。
  新增至少覆盖：① 包目录在但包内文件缺 ⇒ `depsReady:false`（这条是 2.1 的反例，缺一半都不算钉住）；
  ② 整目录链接探不到 ⇒ 触发逐包补救、补救后复检为 `depsReady:true`；③ 补救的写路径集合全在工作树
  之下（§2.2 边界 1）；④ 主仓根本没有 `node_modules` ⇒ 不建任何链接、结论照旧；⑤ 非 win32 分支
  （`platform:'linux'`）行为不变，别把大小写/反斜杠口径顺手改掉；⑥ **R1-a** 摘除动作只允许发生在
  挂载点自身，假 fs 记录里不得出现任何指向主仓的摘除/写调用；⑦ **R1-a** 补救建出的链接目标是**绝对**
  实路径——照抄主仓的相对 target 等于没修，这条要有用例钉住。
- **套件口径（R1-a 改，R1-b 再加硬口径）**：用**仓库自带的 `vitest.config.ts`** 起，纯 junction 下你
  一个 vitest 都跑不了（config 里 `import … from 'vitest/config'` 就 ENOENT，exit 1）；但换一份替身
  config + 绝对路径的 `vitest.mjs`，`.mjs` 那 43 个文件是能跑的（T-176 的 `baseline2.log` 写的是
  `16 failed | 43 passed`，它报告里也点名了 16 个 TS 套件加载不起来）。所以别把"跑不动"当环境缺陷写一句
  就交差——补救做完后，你自己树里应当能跑
  `node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run worker/`。请报**补救前后两
  次**的真实退出码与文件数（前一次应当是 exit 1 / `Cannot find module 'vitest/config'`，后一次是
  证据）。**R1-b**：另跑一次**不带 `worker/` 过滤**的同一个命令，报文件数——补救做对了应当接近
  **59–60 个文件**（`.ts`/`.tsx` 也起来了）；若仍是 **43**，说明 scoped 那一支没修好（见 §2.2 R1-b），
  此时**不许报成功**。全量 60 文件由评审侧在主线现跑。**判色禁用 `命令 | tail`**：管道的 `$?` 是 `tail`
  的，本波评审侧就被这一条骗出过一次假绿（台账 §23）。
- 禁止事项（同上一波，且理由更硬）：不许在 `plugins/fleet-console` 跑 `pnpm install` / `pnpm exec` /
  `check:changed` / `tc:web` / `pnpm run`——本单修的就是这条链路的后果，跑它会把现场改没。
- 额度：`worktree-deps.mjs` 现 400 行，**不在** `editor/size-budget.test.ts` 的表内。若你顺手把它
  加进表，额度取实测行数向上取整到 50，并且**不许动表里任何别的格子**（上一波我立项时只数了既有
  行数、没核额度表，合入即撞闸，账记在我头上，见 §23）。
- 分段提交：2.1 与 2.2 各一笔，守卫落在同一块的那同一笔；无 `git add -A`、无 `--no-verify`、
  不 push、不开 PR。
