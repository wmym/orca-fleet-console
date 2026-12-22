# F-740 派单 brief：PR 映射的模块环——把 lint 欠的 2 条 `no-cycle` 还掉，同时让 `face` 不再有「默认值兜出来的假正确」

- 立单人：评审侧（Qoder Desktop 主会话），2026-12-13
- base：**必须从派发 prompt 首行给出的那个 commit 起**（就是主线 tip）
- 目标仓：`D:/project/orca-fleet-console`
- 体量：只动 `worker/host/pr-map.mjs` 与 `worker/host/pr-map-errors.mjs`（外加一个新叶子模块）之间的
  import 方向，和 `face` 的传法。**不改任何拒绝行为、不改任何文案输出、不改审计键集。**

## 1. 问题（评审侧现读，行号全部 `grep -n` 复验过）

F-738 把拒绝面搬薄了，但搬法留下了两笔欠账，都在台账 §33.2 第 1 条与 §33.1 记着：

1. **搬出来的那两个文件之间有一条环。** oxlint 现报 4 条 `import(no-cycle)`，其中**恰好两条是本波新造的**
   （另两条 `worker/hooks/fleet-hooks.mjs:22` 与 `worker/host/orca-runner.mjs:74` 是既有基线）：
   - `pr-map-errors.mjs:14`：`import { PR_MAP_DELETE_KEYS, PR_MAP_SET_KEYS, PR_MAP_SET_REQUEST } from './pr-map.mjs'`
   - `pr-map.mjs:53`：`import { PrMapValidationError } from './pr-map-errors.mjs'`（`:54-59` 还再导出四个名字）
   这两条边**是我 brief 造的**：§2.1 要「errors 从 pr-map 拿 KEYS」+「pr-map 原样再导出」同时成立。
   两个 `pr-map-errors.mjs:11-13` 的顶注用 `orca-runner.mjs` 的先例为 TDZ 安全性作了辩护——**辩护成立，
   但基线从 2 条 warning 涨到 4 条这件事本身仍是失分**，欠账不能靠「有先例」赖掉。
2. **`face` 有默认值，于是「忘传 face」在两个方向上不对称地坏。** `pr-map-errors.mjs:67`
   `constructor(field, reason, length = 0, { note = '', face = PR_MAP_SET_REQUEST } = {})`。
   现读 `pr-map.mjs` 共 **9 处** `new PrMapValidationError(...)`：
   - 写入口一侧靠默认值：`:422`（形状拒绝）、`:425`、`:428`（`kv_unavailable`）、`:445`（`too_many_entries`，
     只给了 `note` 没给 `face`）——**4 处**。
   - 注销面一侧写明：`:478`、`:482`、`:488`、`:494`——4 处；`:234` 是 `assertPrMapKeys` 内部，
     `face` 由入参带进来，两面共用。
   默认值 = `PR_MAP_SET_REQUEST`（`pr-map.mjs:72`，取 `REQUESTS.setPrMap`）。后果：**将来在注销面
   新加一条忘记传 `face` 的拒绝，审计会把它记成 `fleet.setPrMap`——静默记错面**。而 F-738 §3 那两条
   「两面各一条值断言」钉的是**现有**站点，新站点漏传谁都测不到。
   实测佐证：把 delete 面的 `face` 摘掉（评审侧 187-K2 那一刀的镜像）会红 4 条；但反过来
   「新增一条不带 face 的 delete 拒绝」今天**不可能红**。

## 2. 要做的事

### 2.1 让这两个文件之间只剩一个方向（主件）

判据只有一条，**用命令判，不用形容词判**：

```
node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console
```

必须回到 **123 文件 / 0 error / 2 warning**（剩下的两条就是上面点名的既有 `fleet-hooks` / `orca-runner`）。

- 允许的解法形状（任选其一，交付报告里说明选了哪个、为什么）：
  - **叶子模块**：新建 `worker/host/pr-map-keys.mjs`，把 `PR_MAP_SET_KEYS` / `PR_MAP_DELETE_KEYS`
    与 `PR_MAP_SET_REQUEST` / `PR_MAP_DELETE_REQUEST` 这些**纯常量**放进去（不 import 任何 pr-map 侧
    的东西），方向变成 `pr-map.mjs → pr-map-keys.mjs ← pr-map-errors.mjs`，环自然断。
    注意 `PR_MAP_SET_KEYS` 现在派生自 `FIELD_SPECS`（`pr-map.mjs:185-192`，规格表带 `checkKey` 等
    校验函数）——**不许为了搬键清单把校验函数一起搬**，也不许在叶子模块里手抄四个键名
    （那就是 F-738 §2.3 刚消灭的「第二份事实」）。可行做法是把「字段名顺序表」放进叶子、
    `FIELD_SPECS` 在 `pr-map.mjs` 里用 `字段名 → 限额/校验器` 组装，使 `PR_MAP_SET_KEYS` 仍是唯一清单。
  - **参数化文案**：`REASON_TEXTS.bad_payload`（`pr-map-errors.mjs:46-51`）改成由 `pr-map.mjs`
    在构造时把两份清单传进去。**若走这条路，必须同时给「清单被漏传就当场炸」的执法点**，
    否则只是把环换成了更差的静默。
- **不许**用以下任何一种「消警告」：给文件加 `// eslint-disable` / oxlint 抑制注释、改 oxlint 配置、
  把 `import` 换成 `await import()` 或 `require` 绕过静态分析、把再导出改成动态拼装。
  **环要断掉，不是要被藏起来。**
- **真在 import `./pr-map.mjs` 的调用方共 7 个，一个都不许改引用路径**（评审侧逐文件 `grep -c "from '[^']*pr-map\.mjs'"`
  实测各 =1）：`worker/main.mjs`、`worker/host/task-actions.mjs`、`worker/host/pr-map.test.mjs`、
  `worker/host/pr-map-faces.test.mjs`、`worker/host/pr-map-d68.test.mjs`、`worker/host/task-actions.test.mjs`、
  `worker/observer/main-wiring.test.mjs`。
  另外两个「提到」`pr-map.mjs` 的文件是**字符串而非 import**：`shared/fleet-protocol.mjs`（`:201` / `:204`
  的注释，它自己**没有任何 import**）、`editor/size-budget.test.ts`（额度表里的路径串）——别把它们算进引用方。
  `pr-map.mjs:54-59` 的再导出块**必须继续再导出**，并按需要把 KEYS 也从叶子模块原样再导出——
  `pr-map-faces.test.mjs:11-17` 就是从 `./pr-map.mjs` 拿 `PR_MAP_SET_KEYS` / `PR_MAP_DELETE_KEYS` 的。

### 2.2 去掉 `face` 的默认值（功能件）

- `pr-map-errors.mjs:67` 的 `face = PR_MAP_SET_REQUEST` 默认值**删掉**，改为**必填**：
  `face` 缺失、或不在 `{PR_MAP_SET_REQUEST, PR_MAP_DELETE_REQUEST}` 这两个值之内 →
  **构造函数当场抛**（用 `TypeError`，别用 `PrMapValidationError` 自己——那是被它构造的对象）。
  理由：`main.mjs` 两处 catch 写的是 `face: cause.face ?? null`，那个 `?? null` 把「漏传」洗成了
  「合法的 null」，**审计里永远看不见漏传**。宁可让它在测试里炸，也不要它静默落库。
- 于是 §2.1 点名的那 4 处靠默认值的站点（`:422` / `:425` / `:428` / `:445`）**必须显式写出
  `face: PR_MAP_SET_REQUEST`**。`main.mjs` 两处 catch 的 `?? null` 兜底**这轮保留**（它是
  「旧数据 + 意外形状」的最后一道），但要在报告里说明：有了构造闸之后它已不可达。
- **审计键集不许动**：仍是 `{field, reason, length, face}` 四个键，kind 仍是 `pr.map.rejected`。
  `pr-map-faces.test.mjs:159` 附近那条 `toEqual` 严格键集断言、以及 `:572-576` 那条派生断言
  **都不该红**——红了说明你改了行为而不是改了依赖方向。

## 3. 测试矩阵（新用例进**新格** `worker/host/pr-map-errors.test.mjs`，额度按落库实测向上取整到 50 自报）

**落点先读清楚，别挤**：`pr-map.test.mjs` 实测 **650 / 额度 650，零余量**；
`pr-map-faces.test.mjs` 实测 **591**、**未登记**、吃默认测试档 600 → **只剩 9 行**
（F-738 把它的余量从 ~105 吃掉了）；`pr-map-d68.test.mjs` 实测 246、未登记、~354 行余量。
所以本单新用例**一律进新格 `pr-map-errors.test.mjs`**（要登记进 `editor/size-budget.test.ts`
的 `LINE_BUDGETS`，额度严于默认档并写明取整依据），**不许**为了塞用例去动 faces 那 9 行。

必测：

1. **构造闸**：`new PrMapValidationError('payload','kv_unavailable',0)`（不给 face）必须**抛 TypeError**；
   给一个不在闭集里的 `face: 'fleet.evil'` 同样抛。这条是 §2.2 的执法点，**不许用断言「它不崩」代替**。
2. **9 个站点全带上 face**：遍历一次真实拒绝路径，断言写入口侧 `:422`/`:425`/`:428`/`:445`
   四条的 `e.face === 'fleet.setPrMap'`（`kv_unavailable` 用 `createInMemoryFleetStore` 那套
   kv 不可用的夹具，`too_many_entries` 用写满 `PR_MAP_ENTRY_MAX` 的夹具——**faces 里已有现成形状可抄**）。
3. **环真的断了**：一条**结构断言**——用 `fs.readFileSync` 读两个文件的源码，断言
   `pr-map-errors.mjs` 里**不出现** `from './pr-map.mjs'`。这条比 lint 更早红，也让「把 import
   换成动态 import 绕静态分析」那种做法直接暴露（配合 §2.1 的禁令）。
4. **再导出仍是同一个符号**：`import * as A from './pr-map.mjs'` 与 `import * as B from './pr-map-errors.mjs'`
   里，`A.PrMapValidationError === B.PrMapValidationError`、`A.REASON_TEXTS === B.REASON_TEXTS`
   （KEYS 若也走再导出，一并断言）。这条防的是「搬完变成两份对象」——那 §2.3 的派生就又是两处事实。
5. **既有形状回归**：`bad_payload` 的花括号文案仍逐字等于 `PR_MAP_SET_KEYS` / `PR_MAP_DELETE_KEYS`
   拼出来的串（抄 `pr-map-faces.test.mjs:572-576` 的形状，在新格里再钉一次，**不许**把 faces 那条删掉腾行数）。

## 4. 门禁与体积（命令写死，别自己发明）

- 全量套件：cwd `plugins/fleet-console`，绝对入口
  `node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run`（基线 **61 文件 / 2275 测试**）。
  **只认这条命令自己的退出码**，不许 `... | tail`（管道拿到的是 tail 的 0）。
- lint：仓库根 `node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console`
  → **必须 123 文件 / 0 error / 2 warning**。文件数若变，报告里解释新增了哪个文件。
- 格式：**`plugins/fleet-console/**` 在工作树里 `oxfmt --check` 天然假红**（主仓 `core.autocrlf=true`）。
  正确判据：把 blob 以 **LF** 写到**放着 `.oxfmtrc.json` 的仓库外临时目录**
  （`%LOCALAPPDATA%/Temp/…`），用**绝对路径** `node D:/project/orca-fleet-console/node_modules/oxfmt/bin/oxfmt --check <file>` 判。
- 额度（评审侧 `git show HEAD:./<f> | grep -c ''` 实测）：`pr-map.mjs` **531/550**、
  `pr-map-errors.mjs` **80/100**、`pr-map.test.mjs` **650/650（零余量，不许动）**、
  `pr-map-faces.test.mjs` **591/默认 600（9 行）**、`main.mjs` **2864/2900**。
  新格 `worker/host/pr-map-keys.mjs`（若走叶子方案）与 `.test.mjs` 按落库实测向上取整到 50 自报。
  **不许抬任何既有格。**

## 5. 纪律

- **零改动清单**：拒绝的**行为**（谁被拒、拒绝顺序、消息文本）、审计 kind 与 detail 键集、
  `FIELD_SPECS` 里四组 `限额 + 校验器` 的配对关系、`shared/fleet-protocol.mjs` 的 `REQUESTS` 取值、
  任何 `editor/**`（除 `size-budget.test.ts` 登记新格）、`worker/surface/**`（那是隔壁单的写域）。
- **不许碰的邻单文件**：`worker/host/deps-shell*.mjs`、`worker/surface/recycle*.mjs`、
  `worker/host/worktree-deps.mjs`（实测 700/700 零余量）。
- 不许改 git config、不许建/删 `node_modules` 里的任何东西、不许跑 `pnpm install|exec|run`。
- 提交分段：§2.1 断环一笔、§2.2 构造闸一笔、§3 测试一笔——**断环那一笔必须是无行为变化的纯搬迁**
  （评审侧会逐字节比对搬迁前后文本，并比对 `bad_payload` 的输出串）。

## 6. 交付报告必须回答

1. 断环选了 §2.1 的哪条路？贴改动后 `pr-map.mjs` 与 `pr-map-errors.mjs`（和新叶子）**各自完整的
   import 语句清单**——我要看方向，不要看结论。
2. lint 的实测原文（`Found N warnings and M errors.` 那一行 + `Finished … on K files`）。
   回到 2 warning 了吗？没回到就是没做成。
3. `pr-map.mjs` / `pr-map-errors.mjs` 搬前搬后实测行数；新格额度各是多少、登记在哪一行。
4. §2.2 加了构造闸之后，`pr-map.mjs` 里 9 个站点各自的 `face` 实参是什么（逐站点名 + 值），
   以及 `main.mjs` 那个 `face: cause.face ?? null` 现在还有没有可达路径。
5. 你跑了哪几刀反向取证？至少要含：①把新叶子里某个键名手抄改错（派生断言应红）
   ②把再导出删一行（引用方应红）③把 §2.1 的 import 用 `await import()` 藏起来（结构断言应红）
   ④把某个站点的显式 `face` 删掉（构造闸应红）。每刀贴退出码与红用例名。
