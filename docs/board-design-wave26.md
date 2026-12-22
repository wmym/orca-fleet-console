# 作战地图设计符合度与智能体派发设计（波 26 · 可采 PRD）

> 状态：设计待评审 → 可采入 `FLEET-CONSOLE-PRD-FIX.md`
> 证据基线：`feat/fleet-console` @ `f80f73db`（46 文件 / 1978 用例 / oxlint 0 error 2 warning）
> 视觉基准：`mockups/fleet-board.html`（1600×780 @2x，dark，整窗，10 任务，详情抽屉展开）
> 真机帧：`orca plugin shot local.fleet-console --editor <repo>/fleet.fleet --width 1600 --height 780`
> 替身帧：`C:/Users/Admin/AppData/Local/Temp/fleet-review/tree-shot/`（现打包当前主线 `editor/board.tsx`
>
> - 带 `parentTaskId` / `dependsOn` 的夹具，1600×780 @2x）

---

## 0. 基准本身的三处歧义（先说清，否则「不符合预期」会被误判）

1. **mockup 里根本没有树**。全文搜 `tree|项目树|project|子任务|subtask|depends` 只有 3 处命中，
   全是无关的 worktree 文案。项目树是 F-702/F-703 按 PRD 加的，口径见
   `docs/F-702-F-703-tree-view.md`。**所以「树和原型差太多」不是实现跑偏，是树从未有过视觉基准。**
   - **⚠️ 更正（2026-12-11，F-714）**：上述结论只对 `mockups/fleet-board.html` 成立。树一直有视觉基准，是
     `D:/project/ai-fleet-console/.taste-skill/tree.js`（`renderDesktopTree` / `renderCompactTree`，398 行）+
     `.taste-skill/tree4/desktop-fold.jpg`（2026-10-27 快照，四档：指挥台 → 项目 → 智能体 → 任务 + 未认领泳道）。
     本 PRD 的修复方向以该原型为准，`mockups/fleet-tree.html` / `fleet-tree.png` / `shot-tree.mjs`（2026-12-11 按看板卡语言画的缩进树）方向错误，已作废不进主线。
     新设计稿见 `mockups/fleet-map.html` + `fleet-map.png` / `fleet-map-trace.png`（对齐原型作战地图，DOM+SVG，三档半：指挥台 → 项目 → 任务 → 子任务）。
2. **mockup 早于 F-705/F-706**，所以它里面也没有洞察带。洞察带是按 PRD 有意加的。
3. `FLEET-CONSOLE-DESIGN.md` §3.8 写「主体：按项目分泳道」，而 mockup 与实现用的都是**状态泳道**
   （项目树另开一个 tab）。文档与原型在这条上互相矛盾，本设计**以原型与既有实现为准**，
   并建议把 §3.8 改成「主体：按状态分泳道；项目维度见项目树视图」，否则每次评审都会重复吵这一条。

## 1. 差距清单 → 可采 PRD 条目

| 条目                                         | 现状（已现读核实的行号）                                                                                                                                      | 严重度          | 归入  |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | ----- |
| A 洞察带占约 37% 编辑区高度且不可折叠        | `editor/board.tsx:1426` `.insights{flex:none}`；`buildInsights` 在 `:3461` 拼五格，`:3850` 插在工具栏与板面之间；全文件无折叠开关（`collapsed` 只服务项目树） | major           | F-708 |
| B 内部字段名漏进用户可见文案                 | `:3308` `snapshot.starvation 为空（…）`；`:3296-3297` `数据源：snapshot.starvation（…）`；`:3246` title 里的 `taskFailureView` / `FAIL_CLASS_META`            | major           | F-709 |
| C 洞察读数是实现者口径                       | `:3338` `均值口径：可见 N 张卡`；`:3350` / `:3362` `平均轮次 14 分母 8/10 条有数据`、`平均 token 52501 分母 8/10 条有数据`                                    | major           | F-709 |
| D 项目筛选器露裸 UUID                        | `:1916` `chip.append(option.known ? option.name : '? ' + option.name, ' ')`——项目无名字时 `option.name` 落成 projectId                                        | major           | F-710 |
| E 泳道/树用原生滚动条（带 ▲▼ 箭头）          | `:1309` `.lane-body{overflow-y:auto}`、`:1410` `.tree{overflow-y:auto}`；board.tsx 内**无任何** `::-webkit-scrollbar` 规则                                    | minor           | F-711 |
| F 卡片标题字体                               | `:1325` `.card-title` **未设 `font-family`**（继承宿主）；真机帧呈等宽粗体，原型是无衬线                                                                      | minor，需先核因 | F-711 |
| G 「需要你」卡片缺 答复 / 聚焦终端 按钮      | 琥珀「需要确认」提示块**已有**；paused 卡操作区只有 `续跑` / `取消`，缺原型里的 `答复` / `聚焦终端`                                                           | major           | F-711 |
| H **项目树信息量远低于泳道卡，且结构不成树** | 见 §2                                                                                                                                                         | blocker         | F-713 |

### F-708 · 洞察带可折叠（P1，改 F-705/F-706 的呈现，不改其能力）

- **默认折叠**：编辑器首帧即收成一行摘要。实测洞察带占 y≈55–345（780 高里的 290px / 37%），
  折叠后板面顶边上移约 200px。
- **摘要口径必须与展开态同源**：不写第二套计算。`buildInsights` 照旧算出五格，折叠时只取每格
  `.insight-head` 的文本节点拼摘要——杜绝「摘要说 12、点开说 13」。
- **状态不持久化**（评审已拍板）：与项目树折叠一致，只存闭包变量，重开编辑器回默认折叠。
- **折叠是呈现、不是筛选**：折叠态不得改变任何计数（泳道数、卡片数、名额）。
- 开关按钮复用 `.tree-caret` + `.insight-label` 现有样式，**不新增任何 token 或颜色**；
  必须带 `aria-expanded` 与 `aria-label`。

### F-709 · 洞察带文案去内部术语（P1）

- 正文与空态里不得出现 `snapshot.*` / `taskFailureView` / `FAIL_CLASS_META` 等字段名。
- 口径说明（数据源、分母口径）保留，但**移到 `title` 属性**，不占正文。
- `分母 8/10 条有数据` 必须改写成操作者读法，例如「平均 14 轮（10 条中 8 条有数据）」。

### F-710 · 无名项目不露 UUID（P1）

- `projects[]` 查不到名字时，chip 显示 `未命名项目` + 短 id（前 8 位），完整 id 放 `title`。
- 参照既有兜底写法 `:3317` `item.entry.projectName ?? item.entry.projectId ?? '未命名项目'`。
- **不许**改 `option.known === false` 的语义（未知项目仍要出 chip）。

### F-711 · 滚动条、标题字体、needs_you 操作区（P2）

- 给 `.lane-body` / `.tree` 加细滚动条（复用宿主 token，不引新色）。
- 卡片标题字体**先核因再改**：`.card-title` 本身没设 `font-family`，等宽来自继承，
  要先确认是宿主根节点还是某个祖先节点设的，不要在 `.card-title` 上硬盖一个字体把问题盖住。
- `paused` / `needsYou` 卡片补 `答复` / `聚焦终端` 两个动作（板内已存在注入与聚焦通道，F-205/F-206）。

---

## 2. F-713 · 项目树重做（P0，本波最大项）

### 证据：同一份快照、同一视口，泳道卡 vs 树行

| 泳道卡有                                                      | 树行                                              |
| ------------------------------------------------------------- | ------------------------------------------------- |
| 最后一条事件（`agent 提问：base 分支用 dev 还是 main？`）     | 没有                                              |
| 操作区（暂停/注入/取消、通过/驳回、抢救改动/重试/带答复重试） | **一颗按钮都没有**                                |
| 已跑时长                                                      | 没有                                              |
| 「需要确认」琥珀提示块                                        | 没有                                              |
| turn / token 消耗                                             | 没有                                              |
| 底座（`qoder`）                                               | 只有状态 / 分支 chip，没有底座                    |
| 依赖徽标                                                      | 有 `依赖 0/1`，但没有任何指向被依赖对象的视觉线索 |

结构问题（`buildTreeArea` `:3149`，`treeRows` `:3164`，`buildTreeHead` / `buildTreeRow` `:3176`）：

- 标题贴最左、元数据贴最右，中间 1600px 全是死区。
- 父子只有约 30px 缩进，**没有连线**（`docs/F-702-F-703-tree-view.md` §6 已登记「没画 SVG 连线」）。
- 项目头是整行灰条（`.tree-project` `:1411`），与任务行只差一个背景色，层级读不出来。
- 底部 `tree-summary`（`:3178`）`命中 10 / 共 10 条 · 上下文 0 条 · 依赖边 1 条` 是内部口径。

### 要做成什么

**结构重做**

1. 真正的层级缩进（每层固定 20px）+ 父子竖向引导线。
2. 项目头做成「分组标题」：项目名 + 计数 + 名额 / 活跃 + 折叠箭头，与任务行在视觉上明确分层
   （不再是整行灰条）。
3. 折叠箭头统一在行首，任务行 / 子任务行都有。
4. 依赖边从 `依赖 0/1` 升级为**带指向信息**：至少显示被依赖任务的 id 与状态。
5. 行布局改为「标题区自适应 + 元数据紧跟标题右侧」，消除横向死区。

**信息补齐（对齐泳道卡，同一套口径）**

1. 最后一条事件
2. 已跑时长 + 超时进度
3. 底座（`agentKind`）
4. turn / token
5. 「需要确认」琥珀提示块（`needsYou`）
6. 操作区按钮（与泳道卡同一套 action spec）
7. 依赖徽标带指向信息

### 红线

- **不新增请求面**：仍 15 请求 + 1 事件，树全部从 `snapshot.projects[]` / `snapshot.tasks[]` 派生。
- **不改 `projectBoard`**：泳道口径、分组、counts、capSource、concurrency、starvation 一字不动。
- **计数口径不变**：`counts`（含 `byProject`）永远全量，筛选只影响 `visibleCount` / `contextCount`。
- **血缘边界判定不变**：孤儿 / 成环 / 自引用 / 跨项目 / 血缘未知 的**判定逻辑**一行不改，只改呈现。
- 折叠仍是呈现、不是筛选（`tree-summary` 计数一字不变）。

### 必须先决策的一件事：密度

树行补齐信息后行高会明显变大。真机当前 **160 条任务**（全部 done），
`docs/F-702-F-703-tree-view.md` §6 写的是「树视图不做虚拟滚动：真机 46 条任务量级下够，上万条再谈」——
**这个前提已经过期**。160 条 × 补齐后的行高，一屏只剩几条。

三个选项，**派单前必须定**：

- **紧凑两段式**：第一行标题 + 状态 + 底座 + 分支 + 依赖 + 时长 + 操作，第二行最后事件（小字灰）。
  行高约 44px，配合项目级折叠可接受；不引入虚拟滚动。
- **虚拟滚动**：行高放开，配虚拟滚动。彻底但改动大，且与现有「全量重绘」模型要协调。
- **详情按需展开**：树行保持单行紧凑，点击行内一个 `▸` 才就地展开成卡片。

### 验收

- 替身帧重截：树视图与泳道视图在同一份快照下，**同一任务**能读到的字段集合必须对得上
  （用 testid 逐字段断言，不靠肉眼）。
- `board-projection.test.ts` 的血缘边界用例（孤儿 / 成环 / 自引用 / 跨项目 / 未知 / 深链 5000 层）
  必须**一条不改、全部仍绿**——只允许改呈现层。

### 落地（T-162，方案 = 纯 Canvas）

密度那一问定的是**纯 Canvas**：整棵树（布局 + 连线 + 节点）画在一张 `<canvas>` 上，靠滚轮缩放 /
拖拽平移浏览，不引入虚拟滚动。渲染器 `editor/board-tree-canvas.ts`，接线在 `board.tsx` 的
`treeAreaFor`（快照推送只 `update` 重排重绘，画布实例活在闭包里跨 render 复用）。

**遗留技术债 · 无障碍**（本节当时判「另开单」，12-13 现读复核后**撤案**）：canvas 对屏幕阅读器不透明——节点文字是 `fillText`
画出的像素、不是可访问文本；折叠 / 缩放 / 平移没有完整键盘与 ARIA 语义（只有 `Enter` 开抽屉、
`+ - 0` 调缩放），倍率放大时文字靠缩放而非重排。备选两条：canvas 旁挂一份视觉隐藏的 DOM 镜像树，
或给 canvas 逐节点 live region 摘要。另见 `docs/F-702-F-703-tree-view.md` §6。

> **债已随 F-714–F-721 清偿，不开单**：纯 Canvas 方案作废，树改走 DOM+SVG 渲染器
> （`editor/board-tree-dom*.ts`，`board-tree-canvas.ts` 及其测试已删除）。现读证据：
> `board-tree-dom.ts:83-84` 舞台 `role="tree"` + `aria-label="项目树"`，`:242-251` 每节点
> `role="treeitem"` + 逐字段 `aria-label`，`:253-258` Enter / 空格激活；节点本体是带
> `tabindex="0"` 的 `<button>`（`board-tree-dom-nodes.ts:47-48` / `:75-76`），所以 Tab 可达、
> 朗读可得。剩下的只是精修项（`aria-expanded`、`role="group"` 包络、roving tabindex），
> 出现真实反馈再立单，不当待办挂着。

---

## 3. F-712 · 板内智能体派发（P1，架构级）

### 需求

用户用自然语言说要干什么，**智能体自己理解任务并派发**——不是让用户在弹层里手填表单。
（F-706 已有的 `agentKind` 下拉是「谁来跑」；本条要的是「谁来帮我把话说成一张单子」。）

### 方案 A（采纳）：一句话派发 → 理解智能体出草案 → 用户确认

```
板内输入框 ──fleet.xxx──▶ worker 起一个短预算无头 qoder-cli 会话
                            │  只做一件事：自然语言 → createTask 参数草案
                            ▼
                     草案回到板上（title / prompt / projectId / agentKind /
                                  briefPath / timeoutSec / maxTurns / budgetUsd）
                            │
                     用户点「确认派发」──▶ 才真发 fleet.createTask
```

### 硬约束

1. **理解智能体必须有硬预算上限**（maxTurns 小、timeoutSec 短），否则它自己就变成一个贵任务。
2. **真发仍走既有幂等键**，不绕过 `fleet.createTask` 的入参校验与 `pending_approval` 门控。
3. **理解失败 / 超时绝不吞掉用户输入**：退化成普通弹层，草稿原样留在表单里。
4. **不接触任何凭据**：该智能体的 prompt 与产物里不得出现 token / secret。
5. **草案不得带 `model` 键**：模型档位只能来自 worker 启动配置 `FLEET_CONSOLE_HEADLESS_MODEL`，
   `fleet.createTask` 入参校验不接受该键、tasks 表无该列。
6. 新增请求面会突破「协议仍 15 请求 + 1 事件」的既有口径，**必须显式记账**。

### 已否决的方案

- **方案 B（只做意图 → 表单预填）**：改动最小，但省不掉弹层，价值不足。
- **方案 C（全自动派发、无确认）**：派发会开 worktree、占名额、花钱，理解错了拦不住，
  且与现有 `pending_approval` 门控直接冲突。

### 落地（T-163）

- 新面 `fleet.draftTask`（协议第 **16** 个请求面，记账在 `shared/fleet-protocol.mjs` 头）；
  实现 `worker/handlers/draft-task.mjs`，面板侧是工具栏「智能派发」→ 轻输入弹层 → 建单弹层预填
  （F-723 起：拆出多张时改开**拆单确认面**，见 §3.1）。
- 硬约束 1 落成了两道闸：`--max-turns 5` + 60s 墙钟（本面自己掐，不等宿主），
  外加 `--permission-mode plan`——理解一句话不需要写权限，比派发默认的 `bypass_permissions` 降一档。
- 硬约束 3 落成三种**返回值**而不是异常：`parse_failed`（含截断脱敏的 `raw`）/ `timeout` /
  `run_failed`，面板对三者的动作完全相同（开空弹层 + 顶部说明 + 原话留在 prompt），
  每种失败都在 `audit` 落一条 `draft.failed`，静默降级查得到。
- 硬约束 4/5：本模块从不读 `orca.secrets`；出口文本一律过 `redactSecretShapes`；
  草案按白名单逐键拷贝，`model` 及任何野键都不透传（模型只在 worker 启动配置里）。
- 没做的：草案质量没做过真机标定（预算与提示词是拍脑袋的上限），也没给「重新理解一次」的入口。

### 3.1 F-723 · 一句话拆单（T-163 的续单，用户直接点名要）

一句话里明明有两三件事（「先拆骨架，再把依赖画出来，最后补验收截图」），T-163 只会吐一张草案，
用户还是得自己拆开发。本单把 `fleet.draftTask` 的成功返回值从 `{ draft }` 换成 `{ drafts: [...] }`，
**协议仍是 16 请求 + 1 事件**——换的是响应形状，不是面数，记账不变。

- **边在 worker 出口就换掉**：模型用 `ref` / `parentRef` / `dependsOn` 表达父子与先后，
  worker 做 Kahn 拓扑排序后把边重写成**清单下标**（`parentIndex` / `dependsOn: number[]`），
  `ref` 不外泄。面板因此只管顺着清单往下建，第 i 张的边总能取到**已建出**的真 id；
  截断（`DRAFT_PLAN_MAX = 5`）先排序后截，绝不会出现「留下的人指向被砍掉的上游」。
- **成环 / 野 ref 落 `parse_failed`**：与「没解析出草案」同一个降级动作，
  但 `reason` 分成 `unknown_ref` / `dep_cycle` / `no_draft_key`，审计里查得出是哪种。
- **确认面复用建单表单 + 一行翻页**：另起一个「拆单模态」迟早和单张建单漂成两套校验口径。
  关系行说「父任务 #1 · 依赖 #1」（用户要的是第几张，不是内部 ref）；「跳过这张」让该项不发，
  下游对它的边到派发时取不到 id 就落空——**宁可断链成根任务，也不静默补一条用户没要的边**。
- **仍不绕任何闸**：逐张走 `taskFormError` 客户端校验，再逐张 `fleet.createTask`
  （worker 侧入参校验与 `pending_approval` 门控一张不少）。中途失败当场停：已建的把 id 记回计划，
  提示写「已创建 N 张，剩下的没发：…」，重试只补剩下的，不重复建。
- 这单顺手关掉了 F-106 遗留的「新建模态仍无 `dependsOn` / `parentTaskId` 输入」——
  要串依赖不必手填 id，说一句话让智能体判断，面板按下标接回去。

---

## 4. 拆单（三单串行）

| 单    | 范围                          | 文件面                                                    | 依赖                 |
| ----- | ----------------------------- | --------------------------------------------------------- | -------------------- |
| T-161 | F-708 + F-709 + F-710 + F-711 | `editor/board.tsx` + 测试                                 | 无                   |
| T-162 | F-713 项目树重做              | `editor/board.tsx` + `editor/board-projection.mjs` + 测试 | base 在 T-161 合入后 |
| T-163 | F-712 方案 A                  | `shared/fleet-protocol.mjs` + worker + `editor/board.tsx` | base 在 T-162 合入后 |

**三单都动 `board.tsx`，必须串行**，并行必撞。

顺序理由：F-708 先做是因为洞察带占 37% 高度，树重做后更需要这块地；F-713 排在 F-712 前面是因为
树是日常主视图，智能体派发是新增能力。

## 5. 验收口径（三单共用）

- `cd plugins/fleet-console && node D:/project/orca-fleet-console/node_modules/vitest/vitest.mjs run` 全绿
  （`pnpm exec vitest` 会卡在依赖校验，不要用）。用例增量对着「主线 tip → 分支 HEAD」数。
- `node node_modules/oxlint/bin/oxlint --config config/oxlint-code-quality-native-plugins.json plugins/fleet-console`
  必须 **0 error**；基线 0 error / 2 warning（既有的 import cycle `worker/hooks/fleet-hooks.mjs`
  ↔ `worker/host/orca-runner.mjs`，不要去动）。
- 分段提交、禁 `git add -A`、不改 git config、不 push。
- 视觉证据一律用替身帧（现打包 + 夹具）或 `orca plugin shot --editor`；
  **`--act` 需要窗口隐藏 / 最小化，不擅自改用户窗口状态**。
