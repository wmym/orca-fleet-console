# F-749：给 F-747 的「推迟」补运行时取证——`quietTicks` 必须跨过被推迟的那个 tick

## 0. 这一单只有一个动作

在 **`worker/host/orca-runner.test.mjs` 现有的那个 F-735 describe 块里**（:2985；订正：原判词写成
「D84 describe」是错的，`spinningRunner` 与 `fsWith` 都在 F-735 那个 describe 内，D84 的在 :2218/:2863
且够不着这套夹具——交付以行号锚为准，这是对的；`spinningRunner` 是那个 describe 私有的，别处够不着）
**加一条用例**：先用旧 mtime 把空转计数攒到阈值，在阈值那一 tick 把转录 mtime 翻进
新鲜窗内证明**本 tick 不报**，再翻回窗外证明**下一 tick 照报且 `quietTicks` 比阈值大**。

不改任何源码、不改任何常量、不加任何文件。**这是一张补漏的测试单**：F-747 的核心断言
「推迟不等于取消」今天只被一句源码文本锚钉住，换一种写法销掉账本，2346 个用例一个都不红。

## 1. 现读证据（评审侧 2026-12-14 在主线 `667e09dc` 上实测）

### 1.1 两把刀存活：把销账写进推迟分支，**全量 2346 例一个都不红**

注入点 `orca-runner.mjs:2621` 的 `if (grace.defer) {`（现读该分支：`:2620` 调
`decideSpinMtimeGrace`、`:2624` 非否决采样、`:2625` continue、`:2628` 才 `spins.push`）：

| 刀  | 注入内容（单行，接在 `{` 后） | 语义             | 实测（跑的是**全量** vitest）                 |
| --- | ----------------------------- | ---------------- | --------------------------------------------- |
| K7  | `entry.ticks = 0`             | 推迟时把计数清零 | **`Tests 2346 passed (2346)` / rc=0**，零红名 |
| K9  | `silenceByTask.delete(key)`   | 推迟时整笔销账   | **`Tests 2346 passed (2346)` / rc=0**，零红名 |

两者都 `restored=OK`（`hash-object` 等于 `rev-parse HEAD:…`），跑完主仓 `git status --porcelain
--untracked-files=no` 为空。也就是说：F-747 最该防的「一条永远新鲜的转录把死任务永久挂在
running」这个形状，**今天的整套测试看不见**。

> **2026-12-14 交付后订正（agent 先指出，评审侧在交付上复刀证实）**：上表 **K9 那一行是我写错了**——
> 接在 `{` 之后的 `delete` 是**惰性变异**：紧随其后的 `:2624` `stashTranscriptSample(key, entry,
> transcript, false)` 会拿同一个 `entry` 把这条账**原样 set 回去**，注入自我抹平。所以「K9 全量全绿」
> 既不能证明也不能否定取证能力，只说明那把刀没切到东西。**真销账的形状是 K9b**（`delete` 落在
> `:2624` 之后、`continue` 之前）：它在 F-749 交付之前同样全量全绿，交付之后是新用例的唯一红名。
> 本节结论不变（K7 与 K9b 都是真变异、都无人检出），但**别把 K9 这一行当证据引用**。

WHY 看不见：§4.4(c) 那条静态锚断言的是推迟分支里不出现 `'ticks: 0'` 这个**字面量**
（冒号写法，对象字面量形状）。而销账的真实写法是赋值 `entry.ticks = 0` 或整笔 `delete`——
一个都不含那个子串。文本锚挡得住它自己预言的那一把刀（K3 改 `resetTicks`），挡不住行为等价的改写。

### 1.1b 对照：同一分支上哪些刀今天**是**认得的（免得本单把功劳记错）

| 刀  | 注入                                                                   | 实测红名                                                                                                                              | 性质                                                      |
| --- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| K11 | `:2624` 的 `transcript, false` → `true`                                | `(c) 推迟路径调 stashTranscriptSample 的第 4 实参是 false` **仅此一条**                                                               | **纯文本锚**，没有任何运行时用例认得                      |
| K12 | `:2620` 的 `nowMs: Date.now()` → `nowMs: 0`（永远算作窗内 ⇒ 永不收口） | `growing 否决本轮判死并把计数清零…` / `F-746 否决看整窗口而非末两样本…` / `unverifiable / quiet / 重启失忆都不否决也不抛穿…` **三条** | 真运行时，但杀它的是**既有** D84 用例，不是本单要加的那条 |

结论要照实说：**「永远推迟」这个方向有运行时取证，「推迟时销账」这个方向一点都没有**。
本单补的正是后半截；§6 的 K11/K12 只是要求你别把它们当成新用例的功劳。

### 1.2 推迟分支在整个集成测试里一次都没被走到

`orca-runner.test.mjs:3042` 的夹具把所有转录格写死 `mtimeMs: 1_700_000_000_000`（2023-11 的定值），
距真实 `Date.now()` 约 2.2 年，而 `orca-runner.mjs:2620` 的 `nowMs` 取的是**真时钟**
（`Date.now()`，不是假时钟）。所以 `EMPTY_SPIN_MTIME_GRACE_MS` 无论取 240s 还是 480s，
既有全部用例都落在窗外 ⇒ 一律 `mtime_stale` ⇒ 照报。**F-747 合入后 2346 例仍全绿，不是因为闸没坏，
是因为没有一条用例把 mtime 递到窗内过。** 这条事实要在用例注释里写明，它是本单存在的理由。

### 1.3 可行性（逐条现读，不是推测）

| 需要的能力           | 现读位点                                                                                        | 结论                   |
| -------------------- | ----------------------------------------------------------------------------------------------- | ---------------------- |
| 运行时读得到计数     | `orca-runner.test.mjs:2925` `expect((await runner.pollEmptySpins())[0].quietTicks).toBe(ticks)` | 够得着，不必碰闭包私有 |
| 可复用的静音面板夹具 | `:3087 spinningRunner(fs)`（quiet 面板 + running qoder-cli 行 + `depFs`/`depHomedir` 注入缝）   | 直接复用，零新夹具     |
| 能把 mtime 递进窗内  | `:3042 fsWith(size, extra)` 的第二实参覆盖 `[FILE]` 格（`:3073` 已在这样用）                    | 不改夹具本体即可       |
| 现成的形状参照       | `:3096–3115` growing 否决用例（同族「否决后必须再攒满」的写法）                                 | 照它的骨架写           |
| 行数额度             | `size-budget.test.ts:61` 给 `orca-runner.test.mjs` 的额度 **4180**，实测文件 **4161 行**        | **只剩 19 行**         |

## 2. 契约：这条用例必须满足什么

命名与位置：紧跟在 `:3096` 那条 growing 用例之后，落进同一个 describe。

1. **前置**：`const fs = fsWith(100)`（mtime 在窗外），`const runner = spinningRunner(fs)`，
   按 growing 用例的骨架跑满 `ticks` 轮 `pollEvents()` + `pollEmptySpins()`，前 `ticks - 1` 轮
   逐轮断言 `toEqual([])`。
2. **阈值那一 tick 翻进窗内**：把 `fs.entries[FILE].mtimeMs` 设成
   `Date.now() - EMPTY_SPIN_MTIME_GRACE_MS + 60_000` 一类的**从常量派生**的量（size 冻结不变 ⇒
   `status` 仍是 `quiet`），本 tick 断言 `pollEmptySpins()` 返回 `[]`。
   **不许写死秒数**：窗口值已经改判过一次（`60814012`），写死的用例下次改数就连坐。
3. **翻回窗外**：把 mtime 改回窗外（例如 `1_700_000_000_000`），下一 tick 断言照报，且

   ```js
   expect(spin).toMatchObject({
     quietTicks: ticks + 1,
     transcriptStatus: 'quiet',
     vetoedCount: 0
   })
   ```

   三格各有刀口，缺任一条本单不收货：

   - `quietTicks: ticks + 1` → 杀 K7 / K9b（销账后根本不攒够，`spin` 是 `undefined`，取属性即抛）。
   - `transcriptStatus: 'quiet'` → 防止有人靠把 size 改动来「让断言成立」（那就是 growing 否决，不是推迟）。
   - `vetoedCount: 0` → 让 K11（把推迟分支的采样写成 `vetoed=true`）在**运行时**也红——今天它只有
     §4.4(c) 那条文本锚认得。这是纵深，不是新刀口。

4. **不许**只断 `toHaveLength(1)`：那只证明「报了」，不证明「账没被销」，K3 类形状照样溜过去。
5. 用例注释里要留下 §1.2 那句事实（既有夹具 mtime 恒在窗外 ⇒ 推迟分支此前零运行时覆盖），
   并写明这条是 F-749 的刀口，别写得像锦上添花。

## 3. 落点与体积（硬墙，先看清再动手）

1. `orca-runner.test.mjs` 实测 4161 / 额度 **4180** ⇒ **净增必须 ≤ 19 行**。上面 5 步的骨架
   （一个 `it` + 前置循环 + 两次 mtime 赋值 + 三条断言 + 注释）按 `:3096` 那条的密度写得下。
   **装不下就退单**，把实测行数和差多少行报回来。
2. 三条**禁止的绕墙手法**（都会被我的静态锚和普查抓到）：
   - 不许动 `size-budget.test.ts` 的额度表——「撞闸后放宽必须评审侧点名」，那是我的格子。
   - 不许把用例塞进 `worker/host/spin-gate.test.mjs`：那个文件里没有 runner，够不着 `quietTicks`，
     写进去只能变成又一条文本锚。
   - 不许新建测试文件绕墙（`spinningRunner` 是 describe 私有，新建只会逼你把夹具再抄一份）。
3. `spin-gate.mjs` / `spin-gate.test.mjs` / `orca-runner.mjs` 三个文件本单**一行都不许多**
   （`git diff --numstat` 里加号必须为 0）。

## 4. 明确不做（做了就是越界，我会直接退单）

1. **不给 `resetTicks` 加消费方**。`decideSpinMtimeGrace` 返回 `resetTicks` 而调用点从不读它——
   这是已知的「写了没人吃」的形状，本单只要求测试钉住**行为**（计数连续），不去改源码让那个字段
   变得「有用」。改成消费它属于行为变更，另单再议。
2. 不改 `EMPTY_SPIN_MTIME_GRACE_MS`（480_000，依据见 brief §2.1 的 12-14 订正）、不改
   `EMPTY_SPIN_TICK_THRESHOLD`（6）、不改 tick 间隔、不改探针四态判据。
3. 不修回收残留目录（那是 F-748，已单独挂账）。
4. 不给推迟/判死新增 DB 字段或事件类型；不改 `spins.push` 的载荷形状。
5. 不改 `fsWith` / `BLANK_DIR` / `spinningRunner` 三个夹具本体（`:3070` 的 reparse 用例依赖它们的现状）。

## 5. 四道闸（自己跑，报告里带退出码）

| 闸       | 命令口径                                                                                                                   | 预期                                          |
| -------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| 全量测试 | cwd=`plugins/fleet-console`，`node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run`                       | rc=0，**65 文件 / 2347 例**（+1 条）          |
| 静态质量 | 仓库根 `node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console` | rc=0，0 错 0 警                               |
| 格式     | 提交后对 blob 跑 `oxfmt --check`（LF 落库态），逐格断言 matched=1                                                          | rc=0                                          |
| 尺寸     | `wc -l` 四个格 + `git diff --numstat`                                                                                      | `orca-runner.test.mjs` ≤ 4180；其余三格净增 0 |

**红绿只认命令自身的退出码**：别写成 `命令 | tail` 再看 `$?`（那是 `tail` 的码）；要过滤就先落文件
再 `grep`，或取 `${PIPESTATUS[0]}`。grep vitest 输出前先剥 ANSI。

## 6. 我会下的刀（你不必替我跑，跑出来一样红就行）

注入点都在 `orca-runner.mjs`，每把我都会验「还原后 hash 等于 HEAD blob」：

- **K7** `:2621` 接 `entry.ticks = 0` → 你的新用例**必须**红（今天全量 2346 例全绿，这就是本单的
  存在理由）。
- **K9b** `delete(key)` 落在 `:2624` 之后、`continue` 之前 → 同上。**注意**：接在 `:2621` 的 `{` 之后
  是惰性变异（紧随的采样会把同一 entry 原样 set 回去），那是我自己写错的口径，见 §1.1 订正。
- **K11** `:2624` 的 `transcript, false` → `true` → 今天**只有** §4.4(c) 那条文本锚红；本单要求你
  新用例的 `vetoedCount: 0` 那一格**也让它红**（这是纵深：文本锚是可以被改写的，行为断言不能）。
- **K12** `:2620` 的 `nowMs: Date.now()` → `nowMs: 0` → 今天已被 3 条既有用例杀掉（见 §1.1b），
  **不算你的功劳也不算你的锅**，列出来只是要你别把它当成新用例能杀的东西。

判据同上：只有在「vitest 确实收集到用例（输出里有 `Tests …` 汇总行）且红名对得上」时才算杀中。
零收集仍以 1 退出是**假红**，我自己刚栽过（台账 §41.2 评审侧自错第 8 条）。

## 7. 禁改格（逐字节，我用 `git diff` 核）

`worker/host/spin-gate.mjs`、`worker/host/spin-gate.test.mjs`、`worker/host/orca-runner.mjs`、
`worker/scheduler/fleet-scheduler.mjs`、`worker/scheduler/fleet-scheduler.test.mjs`、`worker/main.mjs`、
`worker/surface/recycle.mjs`、`worker/handlers/draft-task.mjs`、`editor/size-budget.test.ts`、
`config/oxlint-code-quality-native-plugins.json`、本 brief 与 F-747 brief。
**只有 `worker/host/orca-runner.test.mjs` 一格可以动。**

## 8. 报告要交什么

1. 用例全名 + 它落在第几行到第几行，以及前后 `wc -l` 两个读数。
2. 四道闸各自的命令、退出码、关键汇总行原样粘贴（`Test Files` / `Tests` 两行）。
3. 自证：你自己在 `:2621` 注入 K7、并按 §1.1 订正后的 K9b 各跑一次（跑完还原并验 hash），贴红名。
   **必须带 `Tests …` 汇总行**，只有 `rc=1` 我不认。
4. 你对 §1.2「既有夹具 mtime 恒在窗外」的独立复核：现读 `fsWith` 的 mtimeMs 字面量，以及
   `:3096` growing 用例在你改动前后是否都还绿（它是我这套夹具的哨兵）。
5. 与本 brief 的任何偏差，逐条写「brief 怎么说 / 我怎么做 / 为什么」——我不接受沉默的偏离。
