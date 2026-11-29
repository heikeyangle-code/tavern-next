<div align="center">

<h1>Tavern Next</h1>

<p><b>面向长篇纯文字互动叙事的 Pi 角色扮演扩展</b></p>

<p>
  兼容 SillyTavern 存量 V1 / V2 / V3 / <code>.charx</code> 角色卡、世界书与预设。<br>
  核心思路很简单：<b>让大模型专心写故事，把数值、背包、时间线、记忆检索和视角隔离交给确定性代码。</b>
</p>

<p>
  <a href="https://github.com/heikeyangle-code/pi-android"><img alt="手机端推荐客户端" src="https://img.shields.io/badge/%E6%89%8B%E6%9C%BA%E7%AB%AF%E6%8E%A8%E8%8D%90-Pi%20for%20Android-2563EB?style=flat-square&logo=android&logoColor=white&labelColor=0F172A"></a>
  <img alt="角色卡兼容" src="https://img.shields.io/badge/%E8%A7%92%E8%89%B2%E5%8D%A1-V1%20%7C%20V2%20%7C%20V3%20%7C%20CHARX-2563EB?style=flat-square&labelColor=0F172A">
  <img alt="Pi SDK" src="https://img.shields.io/badge/Pi%20SDK-v1.7%2B-2563EB?style=flat-square&labelColor=0F172A">
  <img alt="零外部依赖" src="https://img.shields.io/badge/%E8%BF%90%E8%A1%8C%E4%BE%9D%E8%B5%96-Zero%20Deps-059669?style=flat-square&labelColor=0F172A">
  <img alt="自动化测试" src="https://img.shields.io/badge/%E8%87%AA%E5%8A%A8%E5%8C%96%E6%B5%8B%E8%AF%95-87%20Passing-059669?style=flat-square&labelColor=0F172A">
  <img alt="MIT License" src="https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF%E8%AF%81-MIT-475569?style=flat-square&labelColor=0F172A">
</p>

<p>
  <a href="#一和其他方案比差在哪里">对比其他方案</a> ·
  <a href="#二3-分钟上手">3 分钟上手</a> ·
  <a href="#三核心功能一览">核心功能</a> ·
  <a href="#四架构拆解给开发者看">架构拆解</a>
</p>

</div>

> **📱 手机端推荐使用配套客户端：[Pi for Android (`heikeyangle-code/pi-android`)](https://github.com/heikeyangle-code/pi-android)**
>
> 免 Root、免 Termux、免折腾本地服务器，Android 本机直接跑。`Tavern Next` 的交互围绕 `Pi for Android` 做了原生触控适配：**扩展中心 14 枚零重复快捷胶囊 + 5 分区原生底部弹窗 + 44 列窄屏 HUD**，整局玩下来不需要手打斜杠命令，单手就能顺滑推长篇。

## 一、和其他方案比，差在哪里？

如果你玩过一段时间的 AI 跑团或酒馆，大概都遇到过这些老毛病：聊过二三十轮后状态栏格式崩坏、重摇分叉后好感和背包对不上、动辄十几万字的大世界卡塞不进上下文、不在场的 NPC 开上帝视角剧透、动态世界书反复击穿前缀缓存导致又慢又贵。

`Tavern Next` 的做法不是往 Prompt 里叠更多提示词，而是把**叙事生成**和**世界状态管理**拆开：

| 对比维度 | 传统酒馆 1.0<br>（SillyTavern 等） | 多 Agent / 云端 AI RPG<br>（商业 SaaS / 多角色编排） | 外置向量 RAG 插件<br>（Chroma 等向量记忆扩展） | **Tavern Next** |
| :--- | :--- | :--- | :--- | :--- |
| **状态与数值** | 靠 Prompt 要求模型手写状态栏或 HTML，轮数一多容易崩格式 | 代码强控规则，但通常绑定固定系统（如 D&D 5e） | 只能召回文本片段，管不了确定性数值、背包和状态机 | **事件溯源账本（`rp:tx`）+ 双极数值 + CFSM 心态轨道**，不绑规则体系，兼容任意世界观 |
| **长卡与大世界** | 几十万字纯文字卡只能硬塞或手拆世界书，极易撑爆上下文 | 依赖平台自带编辑器录入，不兼容社区存量角色卡 | 切片后容易丢章节结构，检索噪声会把无关段落硬塞进来 | **48K 直通 + 400K 双轨无损拆章**，骨架常驻前缀、细粒度父子切片按需召回 |
| **缓存命中与文笔** | 动态世界书常插在历史中间，反复击穿前缀缓存；正文混杂状态栏 | 多 Agent 串行请求导致首字慢、费用翻倍，文风容易割裂 | 动态召回位置不固定，缓存命中不稳定 | **三区字节冻结（Zone 1 恒定 + Zone 2 纯净历史 + Zone 3 瞬态尾帧）**，正文纯文字零污染 |
| **分叉与回溯** | 切分支或重摇后，外部状态栏常和剧情错位 | 多数不支持自由树状分叉 | 向量库和对话分支脱节，删楼层后容易留“幽灵记忆” | **原生挂载 Pi Session Tree**，重摇、回溯、跳书签、撤销时所有状态 100% 同步还原 |
| **视角隔离与因果** | 很难阻止不在场的 NPC 读到全量设定和秘密 | 平台内部实现，玩家通常不可见也不可控 | 向量相似度召回不区分“谁在场、谁知道” | **`PCView` / `DirectorView` 视角隔离 + 统一因果总线**，物理隔离认知盲区，时钟/违约/伤势自动联动 |
| **部署与手机体验** | 桌面 Web 架构硬套小屏，手机端需 Termux 或自建服务 | 开箱即用，但闭源、按月订阅、数据在云端 | 需额外部署向量库和 Embedding 服务 | **本地优先 + BYOK + 零外部运行时依赖**，配 `Pi for Android` 开箱即用 |

### 最能拉开体验差距的五个地方

1. **40 万字纯文字巨卡也能稳稳跑**：48K Token 以内的设定直接完整放进冻结前缀；超过阈值（最高实测 400K 字符）自动切双轨——保留完整世界骨架在前缀，细部设定走父子切片 + 去噪 BM25 + 2 跳实体图谱 PPR + 实时语义 RRF 召回，不删设定也不挤爆上下文。
2. **老卡无损接管，纯文字卡也能自动长出账本**：导入带 MVU / YAML / HTML 状态栏的老卡时，引擎会先把数值、双极区间和物品无损提取出来，再把前端代码壳洗成干净纯文字；纯文字小说卡点一下「✨ AI 深度建档」也能自动按卡型拆出初始状态和防剧透门禁，而且会按卡型克制处理，不会给日常互动卡硬塞战斗数值。
3. **重摇、分叉、撤销时状态绝不串台**：所有数值、物品、心态、伏笔、秘密、时间推进都以隐藏事件节点挂在 Pi 会话树上。你往前重摇、跳书签或者点一键撤销，整个世界的状态会跟着对话分支一起精确回到那一轮。
4. **不在场的 NPC 不会开上帝视角**：每条秘密事实都记录见证者列表，上下文组装和工具查询统一走视角投影（`PCView` 面向玩家，`DirectorView` 面向幕后推演）。再加上后台离场日程、NPC 之间独立的关系网和统一因果总线（时钟满了、违约了、重伤了会自动触发连锁反应），配角不再围着玩家原地冻结。
5. **针对 2026 旗舰模型与思考模型做了专门校准**：没有照搬老模型的窄预算去阉割新模型能力，默认给足 Zone 1 / Zone 3 空间和 900 字完整切片；同时针对 DeepSeek / Gemini / Claude 等思考模型常见的只思考不吐正文、`maxTokens` 不足、工具标签漏进正文等问题内置了静默自愈与清理。

## 二、3 分钟上手

### 方式一：手机端直接玩（推荐）

1. 安装配套客户端 **[Pi for Android (`heikeyangle-code/pi-android`)](https://github.com/heikeyangle-code/pi-android)**。
2. 打开 App，把本仓库链接发给 AI 让它安装启用：
   > 请帮我安装并启用这个角色扮演扩展：`https://github.com/heikeyangle-code/tavern-next`
3. 装好后点开「扩展中心 → **🎭 换卡/书签**」（或输入 `/rp`），内置文件选择器会自动扫描下载目录里的 `.png`、`.charx`、`.json` 角色卡、世界书和预设，点一下即可开局。

### 方式二：电脑端使用

如果你已在电脑上安装 [Pi CLI](https://github.com/earendil-works/pi)，克隆到扩展目录并 `/reload` 即可：

```bash
git clone https://github.com/heikeyangle-code/tavern-next.git ~/.pi/agent/extensions/tavern-next
```

输入 `/rp` 打开启动器，或用 `pi --rp-card <card-slug>` 单会话直接绑定指定角色卡（严格单会话隔离，不会污染你的正常编程会话）。

## 三、核心功能一览

### 1. 手机端 14 枚零重复快捷胶囊

在 `Pi for Android` 扩展中心里，所有高频操作按真实游玩动线排成 4 组，职责单一、互不重复：

| 分组 | 快捷胶囊 | 作用 |
| :--- | :--- | :--- |
| **回合改写（3）** | `🔄 重摇回复` · `✂️ 局部改写` · `▶ 续写剧情` | 非破坏性分叉重摇、局部定向改写、无缝续写 |
| **输入辅助（4）** | `⚡ 快捷回复` · `✍️ 代写回复` · `💡 行动建议` · `💭 场外提问` | 动作宏、代写草稿填入输入框、3 个情境建议、零污染场外提问（也支持行内 `((OOC))`） |
| **剧情推演（1）** | `🎲 掷骰/推演` | 轻量动作单：快捷掷骰检定（含优势/劣势/DC）、推演切场/跳时间、零污染幕后小剧场、群像镜头切换 |
| **核心面板（6）** | `📜 任务板` · `👥 人物` · `🧠 记忆设定` · `🎬 导演台` · `📊 世界面板` · `🎭 换卡/书签` | 4 大业务分区一键直达 + 5 分区世界总控面板 + 纯净换卡/书签/存档/退出入口 |

### 2. 记忆、检索与工作上下文调控

- **四层世界书合并**：按 `玩家马甲专属书 > 主角色卡世界书 > 同场共演卡 > 全局世界书` 优先级合并，完整支持 CCV3 `@@` 装饰器、正则触发、`AND_ANY`/`AND_ALL`、`delay_until_recursion`、互斥组加权以及无损 CCV3 导出。
- **混合召回引擎**：本地去噪 BM25（支持中/日/韩/英文）+ 2 跳实体共现图谱 PPR + 实时语义 RRF（支持在 280ms 内融合向量相似度），并用 MMR 多样性排序防止单一来源霸占预算。
- **双时态事实与记忆书**：旧事实被新剧情覆盖时自动标记失效轮次而非硬删，避免新旧设定打架；长对话旧楼层可一键归档为记忆书章节并隐藏，不丢前尘往事。
- **工作上下文可控（X-Ray）**：在 `🧠 记忆设定` 顶层随时查看当前召回了哪些条目、前缀缓存命中连击、上下文占用，并可临时置顶（Pin）或静音屏蔽（Mute）指定条目。

### 3. 玩家马甲系统（Persona v2）

- 一次创建、跨卡复用，支持按角色卡自动绑定常用马甲。
- 除了姓名、外貌和背景外，还支持配置**潜伏/伪装身份**（HUD 与上下文自动按伪装名对外呈现）、**个人秘密**（接入视角隔离）、**马甲专属世界书**、**初始携带物品**与**技能检定加值**。
- 支持把当前会话角色卡一键转成玩家马甲，方便反串或换视角游玩。

### 4. 活世界、剧情导演与文笔护栏

- **确定性世界模拟**：角色心态轨道（CFSM，拒绝跨级秒软）、双向数值与防扣负背包、动态着装/伤势/手持/站位（物理场景）、地点路网拓扑、势力声望与警戒度、进度时钟、动态剧情卡（Storylets）、承诺契约与伏笔追踪。
- **统一因果总线**：时钟填满、违背承诺、关系破裂、重伤或离场日程到期时，自动产生可追踪的因果回响和状态联动。
- **开箱文笔护栏**：默认开启防抢戏守卫（严禁代演玩家）、反顺从阻力（戒备/敌对角色不轻易讨好）、群像聚光灯调度、会话级动态反套话（只避让本局真正在复读的句式），以及公历/明清年号/虚构星历的代码级时间线校验。
- **导出与迁移**：一键导出不含 OOC 与系统提示的纯净 Markdown 小说，或导出 `.rp-save.json` 世界存档快照，百轮长篇随时带进新会话或新模型继续演。

## 四、架构拆解（给开发者看）

全库 **0 第三方运行时依赖**，基于 TypeScript 编写，当前 **87 项自动化测试**与检索基准全绿。

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│  Zone 1 · 冻结前缀 (SHA-256 校验字节恒定 · 优先命中供应商 KV-Cache)             │
│  精简引擎协议 + 预设前段 + 卡面设定(≤48K直通 / >48K双轨骨架) + 原样对话示例     │
├──────────────────────────────────────────────────────────────────────────────┤
│  Zone 2 · Append-Only 纯净历史流 (绝不篡改旧消息 · 隐藏楼层与 OOC 自动过滤)     │
│  [开场白] → [玩家1] → [叙事1] → ... → [玩家N]   (状态变动存为隐藏 rp:tx 节点)  │
├──────────────────────────────────────────────────────────────────────────────┤
│  Zone 3 · 瞬态尾帧 (context 钩子发完即丢 · 不落盘 · 动态预算最高 28K tok)      │
│  状态快照 | 物理站位 | 四层世界书+400K父子切片(MMR+PPR+RRF) | 视角隔离盲区     │
└──────────────────────────────────────────────────────────────────────────────┘
                                       ▲
         [ 统一因果总线 causal-bus ] ───┴─── [ 视角投影 epistemic-projection ]
          时钟 / 违约 / 伤势 / 离场日程          PCView（玩家） / DirectorView（幕后）
```

<details>
<summary><b>1. 核心模块源码地图</b></summary>

- **上下文与导演调度（`src/context/`）**：`zone-builder.ts`（三区组装、48K/20K 巨卡分流、三层 X-Ray）、`epistemic-projection.ts`（`PCView` / `DirectorView` 视角投影）、`salience-director.ts`（场景张力与 MMR 多样性排序）、`token-budget.ts`（CJK/假名/韩文/Emoji 精准估算）。
- **状态与因果引擎（`src/engine/`）**：`state-replay.ts`（事件溯源重放与可逆撤销）、`causal-bus.ts`（时钟/违约/关系/日程因果联动）、`cfsm.ts`（心态轨道校验）、`inline-delta.ts`（零 RTT 行内微增量协议 `stat:`/`bond:`/`clue:`/`spatial:`）、`settlement.ts`（双轨结算与 CAS 防脏写）、`dice.ts`（真随机掷骰与安全 DC 校验）、`temporal.ts`（历法与年号算术）、`entity-hygiene.ts`（实体清洗与同义归并）。
- **卡体解析与 400K 知识库（`src/parser/`）**：`unpack.ts`（PNG/CHARX 解包与安全限流）、`card-compiler.ts`（V1/V2/V3 编译与无损 CCV3 导出）、`card-knowledge.ts`（400K 巨卡章节拆解、同音/同名消歧与父子切片召回）、`lore-compiler.ts`（四层世界书编译与 CCV3 `@@` 装饰器）、`mvu-salvage.ts`（老卡变量无损打捞）、`sanitizer.ts`（前端壳剥离）。
- **记忆与检索（`src/memory/`）**：`bm25.ts`（多语言去噪 BM25）、`graph-ppr.ts`（指纹 LRU 预索引 2 跳 PPR）、`embedding.ts`（异步向量语义 RRF 融合）、`bitemporal.ts`（双时态事实）、`history-recall.ts`（隐藏楼层隔离的历史回溯）、`compaction.ts`（长对话语义归档）。
- **交互层与 Pi SDK v1.7+ 集成（`src/ui/`、`src/tools/`、`src/index.ts`）**：`shortcuts.ts`（14 枚零重复快捷胶囊）、`dashboard.ts`（5 分区原生移动面板）、`persona-hub.ts`（Persona v2 完整管理）、`hud.ts`（44 列窄屏自适应 HUD）、`rp-tools.ts`（按需检索 `rp_recall` / `rp_history_recall` / `rp_roll` 等工具）、`index.ts`（对齐 Pi v1.7+ 异步 `context`、`turn_end`、`session_compact`、`before_provider_request` 思考模型保底等钩子）。

</details>

<details>
<summary><b>2. 边界与取舍（什么不做）</b></summary>

- **不运行内嵌网页小游戏**：导入时默认清洗 `<script>`、`<style>`、`<iframe>`、内联 HTML 状态栏和 Live2D/VRM 等前端壳（保留全部正文、设定、对话示例、世界书与显示正则，也可随时切回原味直通）。如果一张卡的核心乐趣是内嵌网页点击小游戏，桌面浏览器酒馆更合适。
- **不绑定闭源云端与生图/配音全家桶**：只聚焦一件事——把纯文字互动叙事的文笔、长程记忆、逻辑一致性和手机端单手体验做扎实。

</details>

<details>
<summary><b>3. 设计文档与本地验证</b></summary>

- [AGENTS.md — 移动端交互规范与开发约束](AGENTS.md)
- [01 · 研究索引与架构映射](docs/01-RESEARCH-AND-ARCHITECTURE.md)
- [02 · V1 / V2 / V3 / .charx 解析规范](docs/02-CARD-SPEC-AND-PARSER.md)
- [03 · Pi 扩展生命周期设计](docs/03-PI-EXTENSION-DESIGN.md)
- [04 · 社区角色卡型兼容性矩阵](docs/04-CARD-COMPATIBILITY-AND-MILESTONES.md)

```bash
npm run typecheck   # TypeScript 严格类型检查
npm test            # 运行全部 87 项自动化测试
npm run bench       # 运行 270K 巨卡检索与隔离基准
```

</details>

<p align="center">
  MIT License · 手机端推荐客户端：<a href="https://github.com/heikeyangle-code/pi-android"><b>Pi for Android (`heikeyangle-code/pi-android`)</b></a>
</p>
