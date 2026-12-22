# F-747：空转判死要有第二把闸——静默窗口必须比「真机最长静默工具调用」长

## 0. 这单要改的是一件事：判死的窗口尺寸没有对着真实分布量过

`pollEmptySpins` 现在只有一把闸：**连续 6 个 tick 面板零产出**就判死，F-746 之后多加了一把
「窗口内转录长过就否决」。本单加**第二把独立闸**：凑满阈值那一刻，如果**转录文件本身还新鲜**
（`nowMs - mtimeMs < EMPTY_SPIN_MTIME_GRACE_MS`），这一 tick 不报、但**不清零 ticks**——
语义是「推迟」，不是「取消」。

不做的事全写在 §5，越界即退单。**pane 为什么整轮失明不是本单**（今天仍判不了，见 §5）。

## 1. 现读尺数（2026-12-14，tip = `4a17b2cd`，每条都是评审侧自己跑出来的）

| 位置                                      | 事实                                                                                                                                                                                               |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `worker/host/orca-runner.mjs:1501`        | `export const EMPTY_SPIN_TICK_THRESHOLD = 6`                                                                                                                                                       |
| `orca-runner.mjs:2604`                    | 阈值判定那一支 `if (entry.ticks < EMPTY_SPIN_TICK_THRESHOLD)`——F-746 的采样在这一支里 `continue`，**本单不碰**                                                                                     |
| `orca-runner.mjs:2626-2629`               | F-735 唯一否决权：`transcript.status === 'growing'` → `stashTranscriptSample(key, entry, transcript, true)` + `continue`。**新闸落在这之后**                                                       |
| `orca-runner.mjs:2630`                    | `stashTranscriptSample(key, entry, transcript, false)` 已经在 `spins.push` 之前——**「不否决但仍采样」这一支现成的形状，本单推迟要沿用它**                                                          |
| `orca-runner.mjs:2009-2015`               | `stashTranscriptSample(key, entry, transcript, vetoed)`：`vetoed` 真则 `ticks: 0` 且 `vetoedCount + 1`。**`silenceByTask` 是闭包私有，测试拿不到**                                                 |
| `orca-runner.mjs:1724`                    | `const BLANK_PROBE = { path: null, bytes: null, mtimeMs: null }`——`absent` 与「探针失败/unverifiable(:1750/:1997)」都走它，**mtimeMs 是 null**                                                     |
| `orca-runner.mjs:1800`                    | `no_previous_sample` 那一支是 `{ status:'unverifiable', ...best }`——**同一状态名，mtimeMs 却是真数**（worker 刚重启、没有字节基线但文件在写）                                                      |
| `orca-runner.mjs:1795-1803`               | 探针**已经**算了 `mtimeMs`（选最新 jsonl 就靠它）并随 `{status, path, bytes, mtimeMs, reason}` 返回——**本单不需要任何新 IO 面**                                                                    |
| `orca-runner.mjs:2641`                    | `empty_spin` 的 detail 里**已经**有 `transcriptMtimeMs` 落账（F-735 留的），所以这条读数在生产库里历史可查                                                                                         |
| `orca-runner.mjs:2725`                    | 全文件唯一时钟位点：`pollDispatchFailures({ nowMs = Date.now(), windowMs = ... })`——**调用方传参 + 默认值**。测试里没有 fake timers（`grep useFakeTimers` 零命中），所以时间必须走这个形状才测得动 |
| `fleet-scheduler.mjs:89` + `main.mjs:695` | `tickIntervalMs: 5000`，而 `scheduler.start()` **不带实参**（:2067 于是取 5000）                                                                                                                   |
| `fleet-scheduler.mjs:387`                 | 注释写着「默认 6 tick ≈ 5s tick 下 30 秒」——**与实测不符，见 §1.1**。`orca-runner.mjs:1487` 同一口径。别照抄注释，注释不是尺                                                                       |
| `fleet-scheduler.mjs:1098`                | 唯一调用点 `candidates = await runner.pollEmptySpins()`（无实参）——本单**不改这一行**                                                                                                              |
| `fleet-scheduler.mjs:1322`                | 墙钟兜底 `if (elapsedMs <= timeoutSec * 1000) continue`——**§2.3 说它为什么足够**                                                                                                                   |
| `orca-runner.test.mjs:3042/3087`          | `fsWith` / `spinningRunner` 是 describe 块里的**局部 const，没导出**——新开测试文件拿不到它们，别指望 import 复用                                                                                   |
| 额度                                      | `orca-runner.mjs` **2849/2850（只剩 1 行）**、`orca-runner.test.mjs` 4161/4180（剩 19 行）、`fleet-scheduler.mjs` 2089/2100、`main.mjs` 2870/2900                                                  |

### 1.1 立项的真实分布（本单唯一的尺，别照抄任何旧文档的数字）

T-193 第 1 轮真机时序：`launch 17:48:34.449` → `empty_spin 17:49:10.465` =
**36.016s / 6 tick ⇒ 一 tick 实测 ≈ 6.0s**，判死窗口 ≈ **36s**，不是注释里的 30s。
同轮转录 44 行 / 266,587 字节、最后一次落笔距判死 **8.2s**（台账 §38.1）。

F-746 修完之后，我在收口 T-193 第 2 轮时现读了**它自己那份转录**
（`~/.qoder/projects/C--Users-Admin-orca-workspaces-orca-fleet-console-agent-T-193-2/984803f3-….jsonl`，
462 行 / 451 个时间戳 / 跨度 1101s）的**相邻写入间隔**：

| 间隔 ≥ | 30s | 35s | 45s | 60s | 90s | 120s | 150s | 180s |
| ------ | --- | --- | --- | --- | --- | ---- | ---- | ---- |
| 次数   | 8   | 8   | 5   | 2   | 1   | 1    | 1    | 0    |

median 0s、p90 6s、p99 42s、**max 158s**。

**读法**：一次健康运行里，「活着但转录 30 秒没落笔」发生了 **8 次**；现行判死窗口只有 ≈36s。
也就是说——**面板通道一旦失灵，被误杀几乎必然**，而 F-746 只是把「末两采样」换成「窗口内任一采样」，
没有改掉「窗口比真实静默段短」这件事。第 2 轮能活下来不是 F-746 救的：它全程有 90 条 agent 事件，
`noteRoundSilence` 一直在归零，压根没进这把闸。

## 2. 契约

### 2.1 新常量与它的取值

```js
export const EMPTY_SPIN_MTIME_GRACE_MS = 240_000
```

240s 的依据是 §1.1 的 `max 158s` 再加约 50% 余量。**这个数字不是权威**：你若在 §8 里带命令
量出更低的分布上界（并说明测的是哪一份转录），可以按你的读数调，但**报告里必须留下测量过程**，
不许凭「感觉 4 分钟挺长」改。

> **2026-12-14 落库后订正（评审侧按本节自己给的口径改判）**：交付值定为 **480_000**，不是 240_000。
> §1.1 的 `max 158s` 测的是**面板通道**相邻回执的间隔，它低报了真正承重的量——「进程活着但**转录**
> 没落笔」。评审侧独立现读 174 份转录 / 43434 个间隔，按 gap 两端事件类型分类：
> `tool_use→tool_result`（唯一「真在干活」那一类）n=11965、中位 0.7s、p99 25.1s、**max 300.9s**
> （T-110 sess 29f7676b），`>=240s` 有 1 个、`>=360s` 归零。240s 比这个上界还短约 20%，恰好放过
> 本闸要拦的那一类误杀，故按 300.9×1.6 取 480s，余量构造与原判（158×1.5）同源。
> 残留风险照实写：`model_latency` 那类 max **553.6s**（T-58 sess 1b31278a）仍在窗外，**刻意不放宽**
> ——模型九分钟不回话本身就该收口，它不是「在干活」。测量脚本 `%LOCALAPPDATA%/Temp/fleet-review/gaps36.mjs`。

### 2.2 第二把闸的判据（纯函数，必须能脱离 fs 与 clock 测）

凑满 `EMPTY_SPIN_TICK_THRESHOLD` 之后，在 F-735 的 `growing` 否决（`:2626`）**之后**再走这一把。
判据只看 `mtimeMs` 这一个数，**不看 `status`**：

- `Number.isFinite(transcript.mtimeMs)` 且 `nowMs - transcript.mtimeMs < graceMs` → **本 tick 不报**，
  `ticks` **保持不清零**（推迟而不是取消）。
- 其余一切 → **照报**，具体是：`mtimeMs` 为 `null` / `NaN` / 非数（覆盖 `absent`、`:1750`/`:1997`
  那两支 `unverifiable`），以及新鲜度已过 `graceMs` 的 `quiet`。
- 纪律和 F-735 同源，但方向要说清：**探针拿不出证据时它就没有否决权**，不许用它把收口无限拖住。

> 为什么按 `mtimeMs` 而不是按 `status` 分派：见 §1 表 `:1800` 那行——`unverifiable` 这个名字下面
> 有两种形状，一种 mtime 是真数（worker 刚重启、没有字节基线但文件在写），一种是 `null`（探针失败）。
> 按状态名分派会把第一种误杀；按「有没有新鲜的落笔证据」分派才是本闸要问的那个问题。

### 2.3 推迟不是永不收口——兜底在哪

一条一直新鲜的转录会让空转闸一直不报。这是**故意的**：转录在写 = 这个会话活着，而空转闸的判据是
「什么都没吐」，不是「面板读不到」。真正把这类任务收口的是墙钟 `fleet-scheduler.mjs:1322`
（`timeoutSec * 1000`，T-193 那种 3000s 单就是它兜底）。本单**不要**为推迟另设上限或计数器；
加了就是把两把闸的账混成第三把（§4.4 就是查这个）。

## 3. 落点与体积（这一条是本单的硬墙，先看清再动手）

`orca-runner.mjs` 只剩 **1 行**余量。所以：

1. 新建**零 orca 依赖的纯函数叶子** `worker/host/spin-gate.mjs`：放 `EMPTY_SPIN_MTIME_GRACE_MS`
   与 §2.2 那个判定（入参是普通值 `{transcript, nowMs, graceMs}`，不碰 fs、不碰 clock、不碰闭包态）。
   **返回值要能区分三件事**——「推迟」「照报」「无证据照报」里至少前两个要可判别，别让调用方靠
   真假猜（§4.4 的静态锚要读它）。
2. `orca-runner.mjs` 里**只加调用点**，并且**整文件净行数 ≤ 0**（`git diff --numstat` 里加号必须被
   同笔搬出的纯逻辑抵掉）。可搬的候选：§2.1 常量、`BLANK_PROBE`（`:1724`，纯常量）、
   只依赖入参的判定分支。**搬出去的名字要在 orca-runner 里再导出**
   （`export { … } from './spin-gate.mjs'`），参照 F-742 的做法：**既有测试格一行都不许改**
   （`orca-runner.test.mjs` 与 `main-wiring.test.mjs` 那些从 `orca-runner.mjs` import 常量的地方，
   必须继续 import 得到）。
3. 新用例**全部**落在新文件 `worker/host/spin-gate.test.mjs`。纯函数不需要 `spinningRunner`（§1 表末行），
   所以够得着；`orca-runner.test.mjs` **一行都不许多**（只剩 19 行，别拿来赌）。
   `orca-runner.mjs` / `orca-runner.test.mjs` 两格撞 `size-budget.test.ts` 即退单——那是我的禁改格（§7），
   不要自己调额度。

## 4. 必须有的用例（全在 `spin-gate.test.mjs`）

1. **T-193 第 1 轮形状重放**：`mtimeMs` 比 `nowMs` 只新 8.2s、`graceMs` 取默认 → 推迟、不报。
2. **真死形状一步都没放宽**：`mtimeMs` 为 `null` → 照报；为 `NaN` / 非数 → 照报。
   这是「探针没证据就没有否决权」的正面对照，缺一条我就不认这把闸。
3. **不是永不收口**：`mtimeMs` 固定，`nowMs` 推过 `graceMs` → 照报。并断言推迟这一支
   **不要求清零 ticks**（返回值/出参形状里 `defer` 与 `resetTicks` 必须是两件事，
   否则一条永远新鲜的转录会把死任务永久挂在 running）。
4. **两把闸不串账（静态锚）**：读 `worker/host/orca-runner.mjs` 源码文本，断言
   (a) `spin-gate.mjs` 被它 import 到、(b) 调用点落在 `entry.ticks >= EMPTY_SPIN_TICK_THRESHOLD`
   之后（即 F-735 `growing` 那一支的后面）、(c) **推迟路径调用 `stashTranscriptSample` 的第 4 实参是
   `false`**（把 `vetoed=true` 写上去就是串账——它同时清零 ticks 又 `+1`，两件事一起坏）。
   别把锚写成「`vetoedCount` 只出现在 `stashTranscriptSample` 里」：`vetoedCount` 在
   `:1954`/`:1978`/`:2006`/`:2644` 都有正当出现，那种断言在基线上就是红的。
   这条是 §8 K4 的刀口所在——`silenceByTask` 是闭包私有、新测试文件拿不到，只能这样钉。
   参照 F-745 §3.7 同一手法（静态锚 + 运行时用例分开）。
5. **`graceMs` 可注入**：传 `graceMs: 0` 时行为退化成「没有第二把闸」——这一条是 §2.1 那个数字
   真承重的证明（`graceMs=0` 若还推迟，说明判据写反了）。
6. **`:1800` 那一支的形状**：`status:'unverifiable'` 但 `mtimeMs` 是新鲜真数 → **推迟**（不是照报）。
   这条钉住 §2.2 末尾那个「按 mtime 不按 status」的选择；写反了就退单。

## 5. 明确不做

- **不改 `EMPTY_SPIN_TICK_THRESHOLD`（还是 6）**，不改轮询间隔，不改 `tickIntervalMs`（`fleet-scheduler.mjs:89`），
  也不改 `main.mjs:109` 的 `DEFAULT_POLL_INTERVAL_MS`。动阈值是「把窗口蒙大一点」，
  本单要的是「对着分布量一把独立的闸」，两件事混起来就读不出谁起作用。
  （顺带：§1 已列出注释说 30s、实测 36s——**本单不要顺手去改那两条注释**，那是另一笔账。）
- **不动 F-746 那一行**（`:2604` 那支的 `vetoed` 实参）与 F-735 那一行（`:2626-2629`）。
- **不修「pane 为什么整轮失明」**：第 1 轮那条终端在判死同刻被关掉、tail 没落账（台账 §30.5 我自己换掉的），
  今天判不了。想修观测面请另开单，别在本单里塞 `terminal.read` 的新调用。
- **不加落账字段**。`fleet-scheduler.mjs:1131` 那一组 detail 键（`transcriptStatus`/`transcriptBytes`/
  `transcriptMtimeMs`/`vetoedCount`…）是本单的禁改格，别为了「让推迟可观测」去那儿加键——
  新鲜度年龄评审侧能从 `transcriptMtimeMs` 与 `at` 自己算（F-735 留的账就够）。
- 不给其余五个裸面（`command`/`diff`/`why`/`reportMetric`/`setGithubToken`）接参数闸；
  不合并四套未知键实现；不动 `tasks.terminals[]` 残留（台账 §39.7 第 2 条，是另一笔小账）。
- 不新增请求面、不动面数钉点（`fleet-protocol.mjs:19-20` 记着）。
- **不改 `pollEmptySpins` 的签名**。`nowMs` 在函数内部取 `Date.now()` 后传给叶子——可测性由叶子
  吃 `nowMs` 实参保证（§2.2 那个纯函数形状），不必把时钟一路提到调度器调用点。
  `fleet-scheduler.mjs:1098` 那行无实参调用因此天然不受影响。

## 6. 门禁（改完自己跑，报告贴原命令与原读数）

- `cd plugins/fleet-console && node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run`
  → 现基线 **64 文件 / 2335 例全绿**（tip `f4957828`）。新开测试文件则 65 文件；**用例数只准增，不许红**。
- 仓库根 `node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console`
  → 现基线 **129 文件 / 0 error / 0 warning**（129 是 F-745 合入后的数；新增两个 `.mjs` 会变 131，
  请在报告里写清你那边被扫到了几个文件——**扫不到新文件等于没跑**）。
- 格式以 **blob** 为准（工作树是 CRLF）：`git show <rev>:<path>` 落到带 `.oxfmtrc.json` 的临时目录再
  `node node_modules/oxfmt/bin/oxfmt --check`（**不是 `.bin/oxfmt`**，那不是 node 入口），
  并自己数「matched」——`oxfmt --check` 对没匹配到的目标**退 0**。要求 `SCANNED == MATCHED` 且红数 0。
- 额度：§3 那条净行数硬墙；`size-budget.test.ts` 不许改。
- **判红绿只认命令自身退出码**，别写 `命令 | tail`（那个 `$?` 是 tail 的）；包装脚本要 `exit $rc` 透传。
- **收尾前自证刀已还原**：变异自证跑完后 `git status --short` 必须为空、`git hash-object` 必须等于
  `git rev-parse HEAD:<path>`。子智能体上一单的刀循环在回执里还是「在飞」状态，别学它把没收口的循环留在树上。

## 7. 禁改格

`.oxfmtrc.json`、`editor/size-budget.test.ts`、`worker/observer/entry-module-graph.test.mjs`、
`worker/observer/main-wiring.test.mjs`、`shared/fleet-protocol.mjs`、`shared/param-keys.mjs`、
`worker/handlers/draft-task.mjs`、`worker/host/task-actions.mjs`、
`worker/scheduler/fleet-scheduler.mjs`、`worker/main.mjs`、**`worker/host/orca-runner.test.mjs`**。
允许改动：`worker/host/orca-runner.mjs`（净 ≤0 行）、**新** `worker/host/spin-gate.mjs`、
**新** `worker/host/spin-gate.test.mjs`。

> 自查提醒（上一单我自己吃过）：`git diff <base>..<你的 rev> -- <某路径>` 报「空」**不等于**「没动」——
> 先 `git ls-tree -r --name-only <rev> | grep …` 证明那条路径真的存在，再拿它证明零改动。

## 8. 报告要交什么

1. `git log --oneline` 与 `git diff --numstat <base>..HEAD` 原文（我要看 §3 那堵墙是不是真的被抵平了）。
2. §4 六条的文件名 + 用例名 + 你机器上的绿/红。
3. §6 四条门禁的**原命令 + 原读数**（含被扫描文件数那种锚，光贴「0 errors」不算）。
4. 你对 `EMPTY_SPIN_MTIME_GRACE_MS = 240_000` 的独立复核：你现读了哪份转录、间隔分布怎样、
   与 §1.1 那张表对不对得上。**不符就以你的读数为准并写明**，我按你的数重算验收。
5. 你在 §1 之外新查到的事实——尤其是「§1 哪条尺数不对」。欢迎打脸，只接受带命令与读数的打脸。
6. 已知我会下的刀（你不必替我跑，跑出来一样红就行）：
   - K1 把 §2.2 的新鲜度判定整块删掉 → §4.1 必红；
   - K2 把「拿不出 mtime 就照报」反写成「拿不出 mtime 就推迟」 → §4.2 必红（探针越权的形状）；
   - K3 推迟时顺手把 `ticks` 清零 → §4.3 必红（永不收口的形状）；
   - K4 `graceMs` 写死不可注入 / 或把新鲜度推迟走 `vetoed=true` 记进 `vetoedCount` → §4.5 与 §4.4 必红；
   - K5 顺手把 `EMPTY_SPIN_TICK_THRESHOLD` 从 6 改成别的数 → §5 第一条禁令与我的源码核对必红；
   - K6 判据改成按 `status === 'quiet'` 分派（不看 mtime 真数） → §4.6 必红。
