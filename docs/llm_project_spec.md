# 技术规格说明书 (Technical Specification): 端侧高记忆本地 LLM 陪伴引擎

* **文档版本**: `v1.0.0-MVP`
* **适用引擎**: Google Antigravity / AI 辅助编程工作流
* **关联参考**: `mobile_local_llm_reference.md`
* **目标平台**: Android (11 / API 30+, 推荐 8GB+ RAM)

---

## 1. 产品定义与核心指标 (Product Scope & KPIs)

### 1.1 产品定位
一款 100% 离线优先（Local-First）、数据不出端、支持高度自定义动态人格，并具备**冲突自愈记忆图谱**与**后台主动思考能力**的智能手机原生 AI 陪伴客户端。

### 1.2 核心非功能性指标 (NFRs / SLAs)
| 指标项 | 目标阈值 (Target) | 测量边界与降级条件 |
| :--- | :--- | :--- |
| **冷启动人设加载 TTFT** | `≤ 800 ms` | 命中 UFS 闪存 `KV Session Snapshot` (`mmap` 加载) 时的首字响应延迟 |
| **连续对话 TTFT** | `≤ 450 ms` | 命中 RAM 滑动窗口 KV Cache + 输入期异步预取完成后的首字延迟 |
| **记忆预取检索耗时** | `≤ 50 ms` | 用户输入停顿 `300ms` 触发的 `op-sqlite` (`FTS5` + `sqlite-vec`) 混合检索 |
| **生成吞吐量 (Decode Speed)** | `≥ 15 tokens/s` (中端机)<br>`≥ 28 tokens/s` (旗舰机) | 基于 `Qwen3.5 Unredacted-MAX` 对应设备档位模型，开启 GPU/Vulkan 加速 |
| **内存安全水位 (OOM 防护)** | 峰值 RSS `< 设备物理内存 × 55%` | 触发系统低内存警告（`onTrimMemory`）时立即释放后台模型与缓存 |
| **隐私安全红线** | **零网络遥测与对话上传** | 除用户主动触发从 Hugging Face 下载 GGUF 模型权重外，所有推理、向量化与存储均在本地沙盒完成 |

由于 `Debug.getPss()` 在不可调试的进程中可能返回 0，Android release 构建在启动和前台采样时通过 `ActivityManager.getProcessMemoryInfo` 读取本进程的 `totalPss`（KB × 1024 转为字节）来估算 RSS，采样失败时保留上次有效值。

---

## 2. 系统架构与核心模块划分 (System Architecture)

```text
+-----------------------------------------------------------------------------------+
|                               React Native UI Layer                               |
|  [Chat Stream View]   [Memory Inspector & Editor]   [Persona & Model Manager]     |
+-----------------------------------------+-----------------------------------------+
                                          | JSI (Zero-Copy Sync/Async Bridge)
+-----------------------------------------v-----------------------------------------+
|                           Core Orchestrator (TypeScript)                          |
|  +-----------------------+  +-----------------------+  +-----------------------+  |
|  |  Prompt Assembler &   |  |  Input Lookahead      |  |  Persona State &      |  |
|  |  Token Budget Guard   |  |  Prefetcher (300ms)   |  |  Mood Engine          |  |
|  +-----------------------+  +-----------------------+  +-----------------------+  |
+--------------------+--------------------+--------------------+--------------------+
                     |                    |                    |
        +------------v------+   +---------v---------+   +------v--------------+
        |  Inference Engine |   |  Memory Kernel    |   |  Background Worker  |
        |    (llama.rn)     |   |   (op-sqlite)     |   |   (WorkManager)     |
        +-------------------+   +-------------------+   +---------------------+
        | - Foreground LLM  |   | - State Graph     |   | - 0.8B/2B Extractor |
        | - KV Session mmap |   | - FTS5 + vec      |   | - Conflict Resolver |
        | - LoRA Hot-Swap   |   | - Open-Loop Queue |   | - Proactive Push    |
        +-------------------+   +-------------------+   +---------------------+
```

---

## 3. 设备性能自适应与模型调度规范 (Hardware Tiering & Model Lifecycle)

统一采用 `prithivMLmods/Qwen3.5-abliterated-MAX-AIO-GGUF` 系列模型家族，确保词表、ChatML 模板与控制标签全栈兼容。

### 3.1 硬件自动分档策略 (Device Profiler)
App 首次启动时读取 `TotalRAM` 与 `SoC 型号/GPU 支持度`，自动匹配默认推荐档位（允许用户在设置中手动覆盖）：

| 设备档位 | 硬件判定条件 | 前台主对话模型 | 后台静默记忆模型 | 上下文窗口 (`n_ctx`) | KV 量化 (`cache_type`) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Tier-1 (入门/低内存)** | `RAM ≤ 8GB` 或 无 Vulkan/OpenCL 支持 | `Qwen3.5-0.8B` (`Q8_0`, ~800MB) | 复用前台 `0.8B` (分时互斥锁) | `3072` | `q8_0` |
| **Tier-2 (主流中端)** | `8GB < RAM ≤ 12GB` 且支持 GPU 加速 | `Qwen3.5-2B` (`Q8_0`, ~2.0GB) | `Qwen3.5-0.8B` (`Q8_0`, ~800MB) | `4096` | `q8_0` |
| **Tier-3 (旗舰高配)** | `RAM > 12GB` (16GB/24GB) 且旗舰 SoC | `Qwen3.5-4B` (`Q8_0`, ~4.2GB) | `Qwen3.5-2B` (`Q8_0`, ~2.0GB) | `4096` / `8192` | `q8_0` |

> **量化扩展说明**：若后续构建或引入 `Q4_K_M` 量化版本（体积约为 `Q8_0` 的 55%），Tier-1 可升级至 `2B-Q4_K_M`，Tier-2 可升级至 `4B-Q4_K_M`。

### 3.2 前后台模型互斥与生命周期锁 (Resource Mutex)
1. **前台独占优先**：当 App 处于 `AppState === 'active'`（前台可见）时，强制锁定前台对话模型驻留内存；**严禁**在此时加载后台记忆提取模型，防止双模型并发触发 OOM。
2. **后台静默窗口**：仅当 `AppState === 'background'` 持续超过 `60 秒`，且设备满足 `充电中 OR 电量 > 30%` 时，触发后台任务：
   * 卸载前台模型（先保存当前会话 KV 快照至闪存）；
   * 加载 `0.8B` / `2B` 后台模型执行记忆提取与冲突消解；
   * 任务结束立即释放后台模型内存。

---

## 4. 持久化存储与状态机 Schema 规范 (`op-sqlite`)

单库文件 `memory_core.db`，启用 `WAL` 模式与 `mmap_size = 67108864` (64MB)。

### 4.1 核心数据表定义

#### ① 角色人格与动态情绪表 (`personas`)
```sql
CREATE TABLE personas (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    base_system_prompt TEXT NOT NULL,       -- 静态核心人设 (< 320 tokens)
    lora_path TEXT,                         -- 可选端侧 LoRA 适配器路径
    kv_snapshot_path TEXT,                  -- UFS 闪存中的初始人设 KV 快照路径
    -- 动态内部状态机 (Internal State Vector)
    intimacy INTEGER DEFAULT 10,            -- 亲密度 [0, 100]
    trust INTEGER DEFAULT 10,               -- 信任度 [0, 100]
    mood_valence REAL DEFAULT 0.0,          -- 情绪效价 [-1.0 消极 ~ +1.0 积极]
    energy_level INTEGER DEFAULT 80,        -- 精力值 [0, 100]
    unresolved_thought TEXT,                -- 当前未完结心事 (<= 30字)
    updated_at INTEGER NOT NULL
);
```

#### ② 状态机事实图谱与冲突覆写表 (`fact_nodes`)
用于存储结构化客观事实与偏好，支持**状态覆写（Supersede）**，杜绝新旧事实矛盾。
```sql
CREATE TABLE fact_nodes (
    id TEXT PRIMARY KEY,
    persona_id TEXT NOT NULL,
    entity TEXT NOT NULL,                   -- 实体 (如: "user", "pet_cat", "work")
    attribute TEXT NOT NULL,                -- 属性 (如: "coffee_preference", "health_status")
    value TEXT NOT NULL,                    -- 当前值 (如: "戒咖啡，改喝无糖乌龙茶")
    causal_context TEXT,                    -- 因果背景 (如: "因近期熬夜胃痛")
    confidence REAL DEFAULT 0.85,           -- 置信度 [0.0, 1.0]
    status TEXT DEFAULT 'valid',            -- 'valid' | 'deprecated' | 'uncertain'
    superseded_by TEXT,                     -- 若被覆写，指向新事实的 id
    access_count INTEGER DEFAULT 1,         -- 被召回激活次数
    created_at INTEGER NOT NULL,
    last_accessed_at INTEGER NOT NULL
);
CREATE INDEX idx_fact_lookup ON fact_nodes(persona_id, entity, attribute, status);
```

#### ③ 情景记忆与混合检索表 (`episodic_memories` + `FTS5` + `sqlite-vec`)
```sql
CREATE TABLE episodic_memories (
    id TEXT PRIMARY KEY,
    persona_id TEXT NOT NULL,
    capsule_text TEXT NOT NULL,             -- 蒸馏后的高密度事实胶囊 (<= 45 tokens)
    raw_snippet TEXT,                       -- 原始对话摘要参考
    importance REAL DEFAULT 0.5,            -- 初始重要度 [0.0, 1.0]
    decay_half_life_days REAL DEFAULT 30.0, -- 半衰期天数 (琐事7天，重大事件365天)
    occurred_at INTEGER NOT NULL
);

-- FTS5 关键词全文索引
CREATE VIRTUAL TABLE episodic_fts USING fts5(
    id UNINDEXED,
    persona_id UNINDEXED,
    capsule_text,
    tokenize='unicode61'
);

-- sqlite-vec 向量表 (假设 bge-small-zh-v1.5 维度为 512)
CREATE VIRTUAL TABLE episodic_vec USING vec0(
    id TEXT PRIMARY KEY,
    embedding float[512]
);
```

#### ④ 主动触达与未完结线索队列表 (`proactive_triggers`)
```sql
CREATE TABLE proactive_triggers (
    id TEXT PRIMARY KEY,
    persona_id TEXT NOT NULL,
    source_fact_id TEXT,
    event_summary TEXT NOT NULL,            -- 线索内容 (如: "用户下午2点产品经理面试")
    trigger_at INTEGER NOT NULL,            -- 计划触发时间戳
    precomputed_message TEXT,               -- 后台预先生成的主动关怀文案
    precomputed_kv_path TEXT,               -- 预计算好的 KV Cache 快照路径
    status TEXT DEFAULT 'pending'           -- 'pending' | 'ready' | 'sent' | 'dismissed'
);
```

---

## 5. 核心算法与管线规范 (Core Pipelines)

### 5.1 混合记忆召回与半衰期衰减公式 (Hybrid Retrieval Scoring)
当用户输入停顿 `300ms` 时，并行执行 `FTS5` BM25 检索与 `sqlite-vec` 余弦相似度检索（各取 Top-10），按以下公式计算最终综合得分并取 **Top-3** 注入上下文：

$$\text{Score}(m) = \left(0.65 \cdot S_{\text{vec}}(m) + 0.35 \cdot S_{\text{bm25}}(m)\right) \times 2^{-\frac{\Delta t}{H_m}} \times \left(1 + 0.15 \cdot \ln(1 + C_{\text{access}})\right)$$

* $S_{\text{vec}}(m)$: 归一化语义相似度 $[0, 1]$
* $S_{\text{bm25}}(m)$: 归一化关键词匹配分 $[0, 1]$
* $\Delta t$: 距今经过的天数
* $H_m$: 该记忆的半衰期 `decay_half_life_days`（普通闲聊默认 `7`，日常习惯默认 `45`，核心人生事件默认 `365`）
* $C_{\text{access}}$: 历史被成功召回次数（实现“越常提起越难遗忘”）

### 5.2 后台静默记忆提炼与冲突消解管线 (Background Extraction)
后台唤醒 `0.8B` / `2B` 模型，读取自上次整理以来的未处理对话窗口，强制使用 **JSON Schema 约束输出**（`response_format: { type: "json_object" }`），输出结构严格定义如下：

```json
{
  "mood_delta": { "intimacy": 1, "valence": 0.1, "unresolved_thought": "担心他胃痛还没好" },
  "facts": [
    {
      "entity": "user",
      "attribute": "coffee_preference",
      "value": "戒掉美式咖啡，改喝温水或乌龙茶",
      "causal_context": "连续加班导致胃部不适",
      "confidence": 0.92
    }
  ],
  "episodic_capsule": "2026-12-12 深夜加班胃痛，决定暂时戒掉咖啡。",
  "importance": 0.8,
  "half_life_days": 60,
  "open_loop": {
    "has_future_event": true,
    "event_summary": "周一下午两点项目复盘会",
    "suggested_trigger_offset_hours": 42
  }
}
```

**冲突消解写入规则 (Conflict Resolution)**：
1. 查询 `fact_nodes` 中 `persona_id = ? AND entity = ? AND attribute = ? AND status = 'valid'`。
2. 若不存在旧记录：直接 `INSERT` 新节点。
3. 若存在旧记录且 `new.confidence >= 0.75`：
   * 开启事务：将旧记录更新为 `status = 'deprecated', superseded_by = new.id`；
   * 插入新记录 `status = 'valid'`，并在日志中保留状态变更轨迹供用户检查。

---

## 6. 上下文 Prompt 组装与 KV Cache 复用规范

### 6.1 严格 Token 预算分配 (`n_ctx = 4096`)
```text
+-----------------------------------------------------------------------+
| [Zone A: 0 ~ 400 Tokens] 静态人设 + 动态情绪状态 (KV Snapshot 固化区) |
+-----------------------------------------------------------------------+
| [Zone B: 400 ~ 700 Tokens] 当前有效核心画像 (Valid Core Facts)        |
+-----------------------------------------------------------------------+
| [Zone C: 700 ~ 850 Tokens] 异步预取事实胶囊 Top-3 + 环境锚点 (20 tok) |
+-----------------------------------------------------------------------+
| [Zone D: 850 ~ 3500 Tokens] 最近 6~10 轮原始对话 (环形滑动窗口)       |
+-----------------------------------------------------------------------+
| [Zone E: 3500 ~ 4096 Tokens] 模型回复生成预留区 (Max Output = 596)    |
+-----------------------------------------------------------------------+
```

### 6.2 Prompt 模板结构 (ChatML 格式)
```xml
<|im_start|>system
{{base_system_prompt}}

[Current Internal State]
关系亲密度: {{intimacy}}/100 | 当前心情: {{mood_label}} | 心事: {{unresolved_thought}}
要求：保持角色口吻，自然融入已知记忆，禁止出现安全说教或元评论。<think>

</think>

[Core User Profile (Valid Facts)]
- 称呼: {{user_name}}
- 状态/偏好: {{valid_core_facts_list}}

[Recalled Context & Ambient Anchor]
- 环境: {{time_of_day}}, {{weather_or_activity}}
- 相关记忆:
  1. {{capsule_1}}
  2. {{capsule_2}}
  3. {{capsule_3}}
<|im_end|>
```
*(注：通过注入空标签 `<think>\n\n</think>` 默认关闭 Qwen3.5 的冗长推理过程，保证对话秒回。)*

---

## 7. 功能界面与交互规格 (UI/UX Requirements)

1. **主聊天视图 (Chat View)**：
   * 流式打字机输出，顶部状态栏微弱展示角色当前情绪光晕与内存健康指示灯。
   * 输入框集成 `300ms` 防抖（Debounce）预取钩子，触发检索时静默预热上下文。
   * 气泡长按支持：`重新生成`、`修改回复`、`标记为重要记忆（手动锁定半衰期为 365 天）`。
2. **记忆图谱与状态检查器 (Memory Inspector)**：
   * **有效画像页**：按分类展示当前 `status = 'valid'` 的所有用户属性，支持点击直接编辑或删除。
   * **历史演变时间线**：展示被覆写（`deprecated`）的旧状态与变更原因（如 `喜欢美式 -> [被覆写] 戒咖啡`），体现记忆可解释性。
   * **情绪与关系仪表盘**：可视化展示亲密度、信任度变化曲线及角色当前的“未完结心事”。
3. **模型与性能中心 (Model & Hardware Hub)**：
   * 自动检测并标注本机推荐档位（Tier 1/2/3），支持断点续传下载 Hugging Face `Qwen3.5 Unredacted-MAX` 系列 GGUF 与 `bge-small-zh` 向量模型。
   * 提供一键端侧测速按钮（输出 `Prefill tokens/s`、`Decode tokens/s` 与峰值内存占用）。

---

## 8. 分阶段研发里程碑 (Implementation Milestones)

* **Milestone 1: 工程骨架与记忆内核 (Core DB & Engine)**
  * 初始化 React Native (New Arch) + TypeScript 工程，配置 `op-sqlite` (`FTS5` + `sqlite-vec`)。
  * 实现 `fact_nodes` 冲突覆写算法、半衰期检索公式及配套的单元测试（验证新旧偏好自动覆盖）。
* **Milestone 2: 端侧推理与 KV 快照加速 (Inference & KV Cache)**
  * 集成 `llama.rn`，实现设备 RAM 自动分档逻辑与 `Qwen3.5 Unredacted-MAX` 加载。
  * 实现 Zone A/B 固定前缀的 `saveSession` / `loadSession` KV 磁盘快照缓存与输入期 `300ms` 异步预取。
* **Milestone 3: 动态人格与后台反思闭环 (Persona & Background Dreaming)**
  * 接入 `0.8B` / `2B` 后台 JSON 结构化记忆提取管线与情绪状态机更新。
  * 配置 `WorkManager` 后台定时触发器，实现未完结事件主动推送与预计算 KV 秒回。
* **Milestone 4: 记忆可视化 UI 与端侧调优 (UI & Optimization)**
  * 完成记忆图谱检查器（有效状态/过期历史时间线）与低内存 `onTrimMemory` 降级保护。