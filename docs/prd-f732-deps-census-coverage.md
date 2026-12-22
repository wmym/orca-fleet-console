# F-732 · 依赖通道的检出覆盖面：把「只探一个包就点头」变成一条有计数的审计事实

## 0. 一句话

`worktree-deps.mjs` 现在三种「看起来没问题」的出口都只靠 `probePackageVisible` 复检**一个包**（默认 vitest）就判 `depsReady:true`。
本单加一次**逐包普查（census）**，把 `pkgTotal / pkgMissing / pkgDangling / pkgCensusMs` 写进 `depChannel` 审计 detail。
**本单第一版不许因此翻转 `depsReady`**——先拿到真实计数，再决定要不要拿它当闸门（理由见 §4）。

## 1. 为什么要立这一单（评审侧实测，2026-12-13）

F-729 的补救是逐包建链接（`repairByPerPackageLinks`），但复检只看那一个探针包。评审侧现跑只读扫描
（`%LOCALAPPDATA%/Temp/fleet-review/f732/scan-link-depth.mjs`）：

| 树 | 链接数 | 实目录 | 悬空 | 「目录可达但包内缺 `package.json`」 |
|---|---|---|---|---|
| 主仓 `node_modules`（下钻进 `@scope` 的口径） | 1004 | 81 | **0** | 0 个真包 |
| `agent-T-178/node_modules`（F-729 合入后首启的补救产物） | **1010** | 75 | **0** | 0 个真包 |

对齐宿主侧 `AUDIT#6078` 报的 `linked:1011, skipped:2`：我量的 1010 条链接 + `.bin` 一类；`skipped:2` 是非目录条目。
主仓「顶层 686 条链接」是只数顶层的旧口径，与本表 1004 不矛盾。

**必须照这个口径写结论**：今天的补救**没有**留下半截树（悬空 0、真包缺 `package.json` 0）。
所以本单修的是**检出面缺失**，不是「现在就在骗人」。别在代码注释或报告里写成后者。

可达的漏法（要防的形状）：某条 `realpath` 当场成功、但目标目录里缺 `package.json`（store 被清 / 半截安装），
补救照样把它算进 `linked`，而 `repairedProbe` 只看 `vitest/package.json` ⇒ 结论仍是 `probe_visible` + `depsReady:true`。

## 2. 现状代码事实（主线 `8a33d6fc` 之后，行号现读）

`worker/host/worktree-deps.mjs`（648 行 / 额度 650）：

- `:174 async function probePackageVisible(fs, linkPath, probeFile)` —— 只看一个包内文件。
- `:189 function probeFileFor(probePackage)` —— 探针文件名由此派生。
- `:101 DEP_CHANNEL_STATES = ['linked','preexisting','skipped','failed']`。
- 三个「看着没问题」的出口，**都只调了一次** `probePackageVisible`：
  - `:429` 主仓即工作树本身 → `state:'skipped'`，reason `link_is_source_probe_visible`；
  - `:457-469` 挂载点已有东西 → `state:'preexisting'`，reason `left_untouched_probe_visible`（`:459`）；
  - `:483-495` 整目录 junction 建好 → `state:'linked'`，reason `channel_created_probe_visible`；
  - `:509-512` 补救后复检 → `repairedProbe` + `findRelativeTargets`（`:511`，R1-b，生产不可达，见 F-729 §27）。
- `:295 const made = []` / `:350 return { attempted:true, ok:linked>0, linked, skipped, made }` —— 补救自己知道建了哪几条。

**顺带纠正评审侧自己的一处口径**：立项笔记里写「`preexisting` 分支从不复探」——不准确，`:459` 确实探了，
只是同样只看一个包。本单对这四个出口一视同仁地普查。

## 3. 目标行为

### 3.1 新增纯函数（同文件）

```
async function censusPackages(fs, modulesDir, opts) → { total, missing, dangling, sample, ms }
```

- `total`：认定为「包」的条目数；`missing`：目录可达但 `join(包目录, 'package.json')` 探不到的条数；
  `dangling`：链接本身 `existsSync` 为假的条数（半截树的另一种形状，分开记，别并进 `missing`）；
  `sample`：前 3 条 `missing` 的相对名（口径同 `findRelativeTargets` 的「+首条样本」）；
  `ms`：这次普查耗时（整数毫秒）。
- 遍历口径**照抄评审侧脚本已被验证的形状**：`lstat` 分类；顶层是目录且名以 `@` 开头 ⇒ 下钻一层再看；
  符号链接 `existsSync` 假 ⇒ 记 `dangling` 并跳过其后检查；**绝不 `realpath` 之后再往里写**。
- **跳过这些非包目录**（否则普查结果全是噪声，这是我这次扫描踩到的）：
  `.bin`、`.modules.yaml`、`.package-lock.json`、`.cache`、`.pnpm`、`.vite`、`.vite-temp`、`.vitest-cache`、
  `.pnpm-task-run-state-v1`。用一张导出的常量表承载，别散在判断里。
- 注入的 `fs` 缺 `lstat`/`readdir` 任一 ⇒ 返回 `{ total:0, missing:0, dangling:0, sample:[], ms:0, unsupported:true }`，
  调用方把 `unsupported` 原样带进 detail，**不许**因此判失败。

### 3.2 接到四个出口

`§2` 列的四处「looks fine」结论，在算完 `depsReady` 之后各跑一次 `censusPackages(fs, linkPath)`，
把 `pkgTotal / pkgMissing / pkgDangling / pkgCensusMs`（必要时 `pkgCensusUnsupported`）并进该次返回的 `depChannel`。
`state:'failed'` / 各 `verdict('skipped', …)` 的分支**不跑**（树都没建好，普查无意义且白花时间）。

### 3.3 明确不许做的事

- **不许**让 `pkgMissing > 0` 或 `pkgDangling > 0` 改变 `depsReady` 的真假，也**不许**新增 `DEP_CHANNEL_STATES` 取值。
  本单只出数。翻不翻闸是下一单的事，且必须拿真机计数说话（见 §4）。
- **不许**往主仓 `D:/project/orca-fleet-console/node_modules` 写任何东西（建/改/删/动链接都不行）。
  普查是纯读；测试一律用注入的假 `fs` 或临时目录，不许拿主仓当夹具。
- **不许**递归穿进链接目标去删。本单不该出现任何删除。
- **不许**顺手改 `findRelativeTargets` 的绊线（`channel_repaired_relative_target` 保留，它防将来有人写相对 target）。

## 4. 为什么第一版只报不闸（写进代码注释，别只写在这里）

普查口径里的「非包目录」是有实测代价的：本次扫描 6 条 `missing` 全部来自
`.cache`/`.pnpm`/`.vite`/`.vite-temp`/`.vitest-cache`/`.pnpm-task-run-state-v1`。
把这些从口径里剔掉之后，真包 `missing` 才是 0。也就是说**口径错一点就会把能跑的树判成没依赖**，
而 `depsReady:false` 的直接后果是任务被挡在派发前。先出数、看清真机上到底有几种形状、普查要多久，
再决定翻闸——翻闸那单要能引用本单落进 `AUDIT` 的真实计数。

## 5. 验收（逐条要证据，不接受「应该没问题」）

1. `pkgTotal` 与假 `fs` 夹具里的包数**逐条相等**；`missing` / `dangling` 各有独立用例（悬空不许混进 missing）。
2. `@scope` 下钻一层有用例；不往下两层（`node_modules/@a/@b/x` 不算包）有用例。
3. 非包目录跳过表有用例：造一条 `.pnpm` 目录，它缺 `package.json` 也不许进 `missing`。
4. 四个出口各自 detail 里都带上了计数字段（用例断言 `depChannel.pkgTotal` 存在且等于夹具值）。
5. `unsupported` 用例：假 `fs` 只有 `stat`/`lstat` 时结论不变、不抛。
6. 反向取证：删掉 census 的调用点，**具体那一条**用例必须变红；改完用 blob-hash 证明还原干净。
7. 门禁（命令照抄台账 L151，别凭手感）：
   - 全量套件：在 `plugins/fleet-console` 下用 vitest 绝对入口跑，只认命令自身退出码，禁止 `| tail` 接 `$?`。
   - 强制 oxlint：在**仓库根**跑、目标写 `plugins/fleet-console`（不是 `.`）。
   - 基线对表：合入前主线是 **60 文件 / 2224 测试 / EXIT=0** 与 **120 文件 / 0 error / 2 warnings**。
     数字只许涨不许跌；oxlint 出现 warning 变化要在报告里逐条解释。
8. 报告里写清：普查在最坏情况（≈1000 条链接）下的实测 `pkgCensusMs`，以及它对 worker 首启耗时的影响。

## 6. 额度预授（本单必然撞闸，先给够）

F-729 刚把这两格吃满，别按「大概行」估：

| 文件 | 现状 | 额度 | 本单预授 |
|---|---|---|---|
| `worker/host/worktree-deps.mjs` | 实测 648 | 650 | **700** |
| `worker/host/worktree-deps.test.mjs` | 实测 1033 | 1050 | **1150** |

`editor/size-budget.test.ts` 只准改这两格，注释格式沿用 `// 实测 NNN`。落点超出预授值就先停下报告，别自己再加。

## 7. 交付形态

- 分段提交，无 `git add -A`、无 `--no-verify`、不 push、不开 PR、不 force。
- 临时脚本写到仓库外（`%LOCALAPPDATA%/Temp/fleet-review/f732/`），别进仓。
- 报告要包含：改了哪几处、新增用例清单、门禁三条的**原始命令 + 退出码**、`pkgCensusMs` 实测、以及任何与
  本 brief 不符的地方——照实写，别静默调整口径（F-729/F-731 里你们指出我 brief 的错，都是加分项）。
