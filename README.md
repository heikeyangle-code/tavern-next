<div align="center">

<h1>Tavern Next</h1>

<p><b>面向长篇纯文字互动叙事的 Pi 角色扮演扩展</b></p>

<p>
  兼容 SillyTavern 存量 V1 / V2 / V3 / <code>.charx</code> 角色卡、世界书与预设。<br>
  核心路线：<b>前台单主脑统一执笔 + 后台确定性代码引擎 + 低频异步专职整理</b>——既保住小说级文笔与满血前缀缓存，又把数值、记忆、视角隔离和长篇演化管得明明白白。
</p>

<p>
  <a href="https://github.com/heikeyangle-code/pi-android"><img alt="手机端推荐客户端" src="https://img.shields.io/badge/%E6%89%8B%E6%9C%BA%E7%AB%AF%E6%8E%A8%E8%8D%90-Pi%20for%20Android-2563EB?style=flat-square&logo=android&logoColor=white&labelColor=0F172A"></a>
  <img alt="角色卡兼容" src="https://img.shields.io/badge/%E8%A7%92%E8%89%B2%E5%8D%A1-V1%20%7C%20V2%20%7C%20V3%20%7C%20CHARX-2563EB?style=flat-square&labelColor=0F172A">
  <img alt="Pi SDK" src="https://img.shields.io/badge/Pi%20SDK-v1.7%2B-2563EB?style=flat-square&labelColor=0F172A">
  <img alt="零外部依赖" src="https://img.shields.io/badge/%E8%BF%90%E8%A1%8C%E4%BE%9D%E8%B5%96-Zero%20Deps-059669?style=flat-square&labelColor=0F172A">
  <img alt="自动化测试" src="https://img.shields.io/badge/%E8%87%AA%E5%8A%A8%E5%8C%96%E6%B5%8B%E8%AF%95-88%20Passing-059669?style=flat-square&labelColor=0F172A">
  <img alt="MIT License" src="https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF%E8%AF%81-MIT-475569?style=flat-square&labelColor=0F172A">
</p>

<p>
  <a href="#一为什么不做纯多-agent和其他方案的真实对比">架构对比</a> ·
  <a href="#二3-分钟上手">3 分钟上手</a> ·
  <a href="#三核心功能一览">核心功能</a> ·
  <a href="#四工程架构拆解给开发者看">源码拆解</a>
</p>

</div>

> **📱 手机端推荐使用配套客户端：[Pi for Android (`heikeyangle-code/pi-android`)](https://github.com/heikeyangle-code/pi-android)**
>
> 免 Root、免 Termux、免折腾本地服务器，Android 本机直接跑。`Tavern Next` 的交互围绕 `Pi for Android` 做了原生触控适配：**扩展中心 14 枚零重复快捷胶囊 + 5 分区原生底部弹窗 + 44 列窄屏自适应 HUD**，整局玩下来不需要手打斜杠命令，单手就能顺滑推完百轮长篇。

## 一、为什么不做纯多 Agent？和其他方案的真实对比

玩 AI 跑团和酒馆久了，大家最常纠结三条路：传统酒馆 1.0、多 Agent 编排框架、或者外挂向量 RAG。下面把每条路线的真实利弊摊开讲清楚：

| 对比维度 | 传统酒馆 1.0<br>（SillyTavern 等） | 纯多 Agent RP 架构<br>（多角色/裁判串行编排） | 外置向量 RAG 插件<br>（Chroma 等向量记忆扩展） | **Tavern Next**<br>（单主脑 + 确定性引擎 + 低频后台专职） |
| :--- | :--- | :--- | :--- | :--- |
| **文笔连贯度** | 单模型执笔，但巨型预设和内联状态栏常稀释文风 | **文风容易割裂**：不同角色/裁判各自生成再拼接，读起来像多人接龙 | 单模型执笔，但检索噪声常把无关旧片段硬塞进上下文 | **单主脑统一执笔**，正文永远干净纯文字，零 HTML/状态栏污染 |
| **响应速度与费用** | 1 次请求，但动态世界书插在历史中部，反复击穿前缀缓存 | **慢且贵**：每轮串行发 3～5 次请求，协调额外消耗 2.6×～6× Token，各 Agent 上下文不同导致**前缀缓存几乎归零** | 单次主请求，但动态召回位置不固定，缓存命中不稳定 | **每轮默认仅 1 次主请求**，三区字节冻结（Zone 1 恒定 + Zone 2 纯净历史 + Zone 3 瞬态尾帧），优先吃满 KV-Cache |
| **状态与逻辑一致** | 靠 Prompt 要求模型手写状态栏，聊久了容易崩格式、算错账 | 靠多个 Agent 互相传话同步状态，**轮数一多状态漂移严重**，且常绑定固定规则（如 5e） | 只能召回文本片段，管不了确定性数值、背包与心态阶段 | **确定性事件溯源账本（`rp:tx`）+ 双极数值 + CFSM 心态轨道 + 统一因果总线**，不绑规则体系，零幻觉记账 |
| **长卡与大世界** | 几十万字纯文字卡只能硬塞或手拆世界书，极易撑爆上下文 | 上下文分散在各子代理里，很难统筹 40 万字全局设定 | 切片后容易丢章节层级，难以按势力/实体结构化导航 | **48K 直通 + 400K 双轨无损拆章**，骨架常驻前缀，细粒度父子切片按需召回；巨卡支持**后台异步多卷建档** |
| **分叉与回溯** | 切分支或重摇后，外部状态栏常和剧情错位 | 多数不支持自由树状分叉，分叉后各子代理状态难以回滚 | 向量库和对话分支脱节，删楼层后常留“幽灵记忆” | **原生挂载 Pi Session Tree**，重摇、回溯、跳书签、撤销时所有状态 100% 同步还原 |
| **视角隔离与防剧透** | 很难阻止不在场的 NPC 读到全量设定和秘密 | 靠物理拆 Agent 隔离视角，但代价是前面说的延迟、费用和文风割裂 | 向量相似度召回不区分“谁在场、谁知道” | **代码级视角投影（`PCView` / `DirectorView`）**，按见证者列表物理隔离认知盲区，单模型也能做到不在场不剧透 |
| **手机端与部署** | 桌面 Web 架构硬套小屏，需 Termux 或自建后端 | 多依赖云端闭源服务或复杂后端编排 | 需额外维护向量数据库与 Embedding API | **本地优先 + BYOK + 零第三方运行时依赖**，配 `Pi for Android` 开箱即用 |

### 我们的取舍：把“异步专职”只用在真正值回票价的 3 件事上

2026 年的多篇受控研究已经表明，把每回合对话拆成多 Agent 往往换来成倍延迟和费用，却未必提升一致性。因此 `Tavern Next` 坚持**前台永远只有一个主模型执笔**，只在**低频、后台、需要深度核对且不阻塞游玩**的 3 个环节引入专职异步处理：

1. **40 万字巨卡后台多卷建档**：导入超长纯文字卡（>60K 字）时，可选择「⚡ 后台异步多卷建档」——你立刻就能开玩，后台并发分卷拆解势力、人物别名、防剧透门禁与初始变量，跑完自动落盘并提示。
2. **百轮长篇「睡眠期记忆整理与矛盾审计」**：玩到几十上百轮时，随时在 `🧠 记忆设定` 点一下整理（或 `/rp consolidate`），专职审计器会基于确定性回合号与 ID，排查已被新剧情覆盖的旧事实、漏标已回收的伏笔和潜在设定矛盾，生成可一键确认与撤销的清理单。
3. **大跨度沙盒幕后推演**：日常小切场走轻量单次调用（快）；遇到跨周/跨月/跨年或多势力大沙盒跳时间时，自动切到高预算 `DirectorView` 深度推演，综合势力声望/警戒、离场 NPC 日程、承诺契约与人物关系网生成幕间简报，经你确认后再落盘。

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

输入 `/rp` 打开启动器，或用 `pi --rp-card <card-slug>` 单会话直接绑定指定角色卡（严格单会话隔离，不会影响你的正常编程会话）。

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
- **混合召回引擎**：本地去噪 BM25（支持中/日/韩/英文）+ 2 跳实体共现图谱 PPR + 实时语义 RRF，并用 MMR 多样性排序防止单一来源霸占预算。
- **双时态事实、记忆书与睡眠期整理**：旧事实被覆盖时记录失效轮次而非硬删；老楼层可一键归档为记忆书章节并隐藏；百轮长篇可随时运行「🧹 记忆整理与矛盾审计」去重旧事实、勾销已回收伏笔。
- **工作上下文可控（X-Ray）**：在 `🧠 记忆设定` 顶层随时查看召回条目、前缀缓存命中连击与上下文占用，并可临时置顶（Pin）或静音屏蔽（Mute）指定条目。

### 3. 玩家马甲系统（Persona v2）

- 一次创建、跨卡复用，支持按角色卡自动绑定常用马甲，或把当前会话角色卡一键转为玩家马甲。
- 支持配置**潜伏/伪装身份**（HUD 与上下文自动按伪装名对外呈现）、**个人秘密**（接入视角隔离）、**马甲专属世界书**、**初始携带物品**与**技能检定加值**。

### 4. 活世界、剧情导演与文笔护栏

- **确定性世界模拟**：角色心态轨道（CFSM，拒绝跨级秒软）、双向数值与防扣负背包、动态着装/伤势/手持/站位（物理场景）、地点路网拓扑、势力声望与警戒度、进度时钟、动态剧情卡（Storylets）、承诺契约与伏笔追踪。
- **统一因果总线**：时钟填满、违背承诺、关系破裂、重伤或离场日程到期时，自动触发可追踪的因果回响和状态联动。
- **开箱文笔护栏与 2026 思考模型适配**：默认开启防抢戏守卫、反顺从阻力、群像聚光灯调度、会话级动态反套话（只避让本局真正在复读的句式），并针对 DeepSeek / Gemini / Claude 等思考模型内置 `maxTokens` 下限保护与空白回复/工具标签泄漏静默自愈。
- **导出与迁移**：一键导出不含 OOC 与系统提示的纯净 Markdown 小说，或导出 `.rp-save.json` 世界存档快照，百轮长篇随时带进新会话或新模型继续演。

## 四、工程架构拆解（给开发者看）

全库 **0 第三方运行时依赖**，基于 TypeScript 编写，当前 **88 项自动化测试**与检索基准全绿。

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
                                       │
             [ 低频异步专职层：巨卡多卷建档 · 睡眠期记忆整理 · 大跨度幕后推演 ]
```

<details>
<summary><b>1. 核心模块源码地图</b></summary>

- **上下文与导演调度（`src/context/`）**：`zone-builder.ts`（三区组装、48K/20K 巨卡分流、三层 X-Ray）、`epistemic-projection.ts`（`PCView` / `DirectorView` 视角投影）、`salience-director.ts`（场景张力与 MMR 多样性排序）、`token-budget.ts`（CJK/假名/韩文/Emoji 精准估算）。
- **状态与因果引擎（`src/engine/`）**：`state-replay.ts`（事件溯源重放与可逆撤销）、`causal-bus.ts`（时钟/违约/关系/日程因果联动）、`cfsm.ts`（心态轨道校验）、`inline-delta.ts`（零 RTT 行内微增量协议 `stat:`/`bond:`/`clue:`/`spatial:`）、`settlement.ts`（双轨结算与 CAS 防脏写）、`dice.ts`（真随机掷骰与安全 DC 校验）、`temporal.ts`（历法与年号算术）、`entity-hygiene.ts`（实体清洗与同义归并）。
- **卡体解析与 400K 知识库（`src/parser/`）**：`unpack.ts`（PNG/CHARX 解包与安全限流）、`card-compiler.ts`（V1/V2/V3 编译与无损 CCV3 导出）、`card-knowledge.ts`（400K 巨卡章节拆解、同音/同名消歧与父子切片召回）、`analyzer.ts`（L0 启发式 + L1 单轮/多卷并发 7 维深度建档）、`lore-compiler.ts`（四层世界书编译与 CCV3 `@@` 装饰器）、`mvu-salvage.ts`（老卡变量无损打捞）、`sanitizer.ts`（前端壳剥离）。
- **记忆、检索与睡眠期整理（`src/memory/`）**：`bm25.ts`（多语言去噪 BM25）、`graph-ppr.ts`（指纹 LRU 预索引 2 跳 PPR）、`embedding.ts`（异步向量语义 RRF 融合）、`bitemporal.ts`（双时态事实）、`consolidator.ts`（睡眠期记忆去重、伏笔勾销与矛盾审计）、`history-recall.ts`（隐藏楼层隔离的历史回溯）、`compaction.ts`（长对话语义归档）。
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
npm test            # 运行全部 88 项自动化测试
npm run bench       # 运行 270K 巨卡检索与隔离基准
```

</details>

<p align="center">
  MIT License · 手机端推荐客户端：<a href="https://github.com/heikeyangle-code/pi-android"><b>Pi for Android (`heikeyangle-code/pi-android`)</b></a>
</p>
