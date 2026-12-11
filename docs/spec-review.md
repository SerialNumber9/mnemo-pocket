# Spec 评审与框架修改建议 (v1.0.0-MVP)

> 下列建议中标注 **[已实现]** 的已在 M1 框架中落地（可回退）；**[待决]** 需要产品决策。

## P0 — 影响核心 KPI / 正确性

### 1. Prompt 区块顺序与 KV 前缀复用冲突 [已实现]
llama.cpp 只能复用**未改变的前缀** KV。原 §6.1 顺序为 `A(人设+情绪) → B(事实) → C(召回胶囊) → D(历史)`：
- Zone C 每轮都会变化 → 其后的 Zone D（~2.6k tokens）每轮全部失效，需重新 prefill，中端机上 2.6k tokens 预填充约 2–5 s，**无法满足 450 ms 连续对话 TTFT**。
- Zone A 中混入动态情绪 → 情绪一变，KV 快照即失效。

**改为**：`A 静态人设(快照) → B 情绪+核心事实 → D 历史 → C 召回胶囊+环境锚点(附在最新 user turn 内) → E 输出`。
见 [assembler.ts](../src/core/prompt/assembler.ts)。

### 2. `<think></think>` 放置位置错误 [已实现]
§6.2 把空 think 块放在 system 消息内，Qwen3 系列不会据此关闭思考。正确做法是在 **assistant 回合开头**预填 `<think>\n\n</think>\n\n`（或使用 `enable_thinking=false` 模板参数）。

### 3. FTS5 `unicode61` 分词对中文无效 [已实现]
`unicode61` 不切分 CJK，整句中文会成为一个 token，BM25 基本失效。改用 FTS5 内置 `trigram` 分词器，查询端对输入做滑动三元组 OR 查询（见 `toFtsQuery`）。中长期可考虑 op-sqlite 自定义 tokenizer 接入 jieba 类分词。

### 4. 缺少原始对话表 [已实现]
§5.2 读取「自上次整理以来的未处理对话窗口」，但 schema 中没有消息表。新增 `messages(id, persona_id, role, content, extracted, created_at)`。

## P1 — 健壮性

5. **冲突消解规则不完整** [已实现]：§5.2 未定义 `confidence < 0.75` 与「新值等于旧值」的行为。现规则：
   - 同值 → `reinforced`（提升置信度与 access_count，不新增行）；
   - 低置信矛盾 → 写入 `status='uncertain'`，旧值保持 valid；
   - 新增 `locked` 列：用户在检查器中手动编辑的事实永不被后台模型覆写。
6. **`episodic_memories` 缺少 `access_count`** [已实现]：§5.1 公式需要 $C_{access}$，但该表未定义此列。
7. **Schema 版本迁移** [已实现]：新增 `schema_version` 表与追加式迁移。
8. **小模型输出防御** [已实现]：除 grammar 约束外，`parseExtraction` 对每批 mood delta 限幅（±5 / ±0.5）、规范化 attribute 为 snake_case，避免同一属性因写法不同而无法触发覆写。
9. **RAM 分档容差** [已实现]：系统上报 RAM 比标称值小（8GB 机通常报 ~7.4 GiB），判定时加 0.5 GiB 容差。

## P2 — 平台 / 产品风险 [待决]

10. **iOS 后台限制**：`BGProcessingTask` 由系统调度，无法保证「后台 60 s 后」执行，且后台内存上限远低于前台，加载 2B 模型很可能被 jetsam 杀掉。建议 iOS 端以「充电+锁屏夜间批处理」为主，或在 App 回到前台空闲时做提取。
11. **模型命名不一致**：文中混用 `Qwen3.5 Unredacted-MAX` 与 `abliterated-MAX`；另外 abliterated（去对齐）模型在 App Store / Google Play 审核与内容政策上有风险，建议保留可替换的官方模型档位。
12. **Tier-1 与目标平台矛盾**：目标平台写「推荐 8GB+」，而 Tier-1 定义为 `RAM ≤ 8GB`，即大多数 8GB 机型会落在最低档。建议确认 8GB 机是否应进入 Tier-2（2B Q4_K_M ≈ 1.1 GB 完全可行）。
13. **向量检索按 persona 过滤**：`vec0` KNN 不支持预过滤，当前实现为 over-fetch(k=30)+join。多人设场景建议在 vec0 中使用 `persona_id` partition key 列。
14. **embedding 模型的加载时机**：bge-small-zh 需常驻以支撑 300ms 预取，需计入前台内存预算（~100MB）。
