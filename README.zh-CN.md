<div align="center">

<h1>MnemoPocket</h1>

<p><strong>本地优先的 Android 端侧 AI 陪伴引擎 —— 对话、记忆与推理全部在手机本地完成</strong></p>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache%202.0-blue.svg" alt="License: Apache-2.0" /></a>
  <img src="https://img.shields.io/badge/Platform-Android%20(API%2024%2B)-3DDC84?logo=android&logoColor=white" alt="Platform: Android" />
  <img src="https://img.shields.io/badge/React%20Native-0.89.0-61DAFB?logo=react&logoColor=black" alt="React Native 0.89.0" />
  <img src="https://img.shields.io/badge/TypeScript-6.0-3178C6?logo=typescript&logoColor=white" alt="TypeScript 6.0" />
</p>

<p>
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

</div>

---

MnemoPocket 是一个 **Android-only** 的 React Native 应用（React Native 0.89.0 + React 19.3.0，新架构），核心是一个可单元测试的 TypeScript「记忆内核」：它用分层硬件画像选择本地 GGUF 模型，在后台把对话提炼成事实与情景记忆，再用 FTS5 + 向量做混合召回，让角色能长期记住你说过的事。

## 核心特性

### 本地模型与硬件分档

首次启动读取设备总内存与 Vulkan/GPU 加速能力，自动给出推荐档位（用户可在「模型中心」手动覆盖）：

| 档位 | 判定条件（`src/core/device/tiers.ts`） | 前台模型 | 后台模型 | `n_ctx` |
| --- | --- | --- | --- | --- |
| Tier 1 | 总内存 ≤ 8 GiB，或无 GPU 加速 | Qwen3.5 0.8B `Q8_0` | 复用前台（分时互斥） | 3072 |
| Tier 2 | 8 GiB < 内存 ≤ 12 GiB，且支持 GPU 加速 | Qwen3.5 2B `Q8_0` | Qwen3.5 0.8B `Q8_0` | 4096 |
| Tier 3 | 内存 > 12 GiB（未标记为非旗舰 SoC） | Qwen3.5 4B `Q8_0` | Qwen3.5 2B `Q8_0` | 4096 |

内存判定对系统上报值加了 0.5 GiB 容差（8 GB 机型通常只报 ~7.4 GiB），并以「峰值 RSS < 物理内存 × 55%」作为内存安全水位。

### 后台记忆提炼

- `BackgroundDreamer`：读取未提取的对话窗口，调用后台模型的 JSON 约束输出，写入事实、情景胶囊、情绪增量与未来事件触发器。
- `AutoDreamScheduler`：应用进入后台满 60 秒后自动尝试一轮；被跳过（电量 ≤ 30% 且未充电、尚无人设、前台仍占引擎）时按 60s → 300s 指数退避重试；一轮处理完仍有积压时继续多轮，每个后台会话最多 5 轮。
- `ResourceMutex` 保证前后台模型不会同时驻留：后台提炼持锁期间，前台发送会请求让出并 `engine.stop()` 中止提炼；提炼在步骤间检查并放弃本轮，**不写入部分结果**，消息保持未提取以便下次重试。
- 收到 Android `onTrimMemory` 时取消后台定时器并中止进行中的提炼。

### 记忆内核：事实图谱 + 混合检索

- `FactStore`：结构化事实（entity / attribute / value）。新值同值则强化；高置信冲突覆写旧值；低置信冲突写入 `uncertain` 待确认，旧值保持有效；用户手动编辑或锁定的事实不会被后台覆写；待确认事实可在记忆检查器中确认或丢弃。
- `EpisodicStore`：情景胶囊的混合检索，Top-10 FTS（`trigram` 分词）+ Top-10 向量（bge-small-zh）融合打分。评分公式为向量相似度 0.65 + BM25 0.35，乘以按类别的半衰期衰减（闲聊 7 天 / 习惯 45 天 / 生活事件 365 天）与访问次数增益。sqlite-vec 或嵌入模型不可用时自动退回纯 FTS。
- 输入停顿 300 ms 触发预取召回，发送时直接复用结果，避免在关键路径上做检索。
- 会话 KV 快照保存到应用私有 `kv_snapshots` 目录，再次进入人设时可加载快照减少重复预填充。

### 主动关怀

- 提炼阶段产生的未来事件会进入 `TriggerStore`（`pending → ready`）。到期（due-ready）的触发器以一张可关闭卡片出现在对话页：点按卡片收下，点「关闭」忽略。
- 人设维护 valence / intimacy / trust 等状态，valence 映射为「开心 / 愉悦 / 平静 / 低落 / 难过」的情绪标签参与提示词组装。

### 记忆检查器与导入导出

- 六个分页：有效画像、情景胶囊、待确认（带数量角标）、已锁定、演变时间线、情绪仪表盘。
- 事实可编辑（保存后自动锁定，后台不再覆写）、删除、解锁；待确认事实可采纳或丢弃；情景胶囊可逐条删除；「演变 →」查看同一属性的覆写历史。
- 版本化 JSON 归档导出到应用私有目录 `<filesDir>/exports/`（文件名带时间戳，不覆盖旧文件）；导入时按确定性键去重，只补缺失行，不覆盖本地后续修改。

### 模型下载管理

- `ModelDownloadCoordinator`：手动触发下载，支持断点续传（Range / If-Match）、取消、删除与重新下载。
- 开始前做磁盘预检：所需空间 = 模型大小 + 512 MiB 安全余量，不足则直接报错而不是中途写坏。
- 下载完成按「大小 → SHA-256 → ETag」校验；模型只允许写入应用私有 `files/models`。
- 下载或删除模型后，自动重绑前后台推理引擎与嵌入器（对安装集合做签名去重，避免重复事件重复重绑）。

## 架构

```text
┌───────────────────────────┬──────────────────────────────────┐
│ src/ui —— React Native 界面                                  │
│   ChatScreen · MemoryInspector · ModelHub                    │
│   AppContext：装配引擎、DB、互斥锁、调度、下载               │
└───────────────────────────┬──────────────────────────────────┘
                            │
┌───────────────────────────▼──────────────────────────────────┐
│ src/core —— 纯 TypeScript，可在 Node 中单测                  │
│                                                              │
│  orchestrator/  对话 → 预取召回 → 提示词 → 推理 → 落库       │
│  extraction/    BackgroundDreamer / AutoDreamScheduler       │
│  memory/        FactStore · EpisodicStore · TriggerStore     │
│  prompt/        令牌预算与 ChatML 组装                       │
│  device/tiers   硬件分档与模型清单                           │
│  runtime/       ResourceMutex（前后台互斥）                  │
│  db/            SqlDriver 抽象 + schema / 迁移               │
└───────────────────────────┬──────────────────────────────────┘
                            │
┌───────────────────────────▼──────────────────────────────────┐
│ src/platform —— 原生适配层                                   │
│  op-sqlite（FTS5 / sqlite-vec）· llama.rn（GGUF）            │
│  Android modules：设备信息 / 下载器 / 归档读写               │
└──────────────────────────────────────────────────────────────┘
```

数据流：

```text
用户输入（停顿 300 ms 后异步预取：FTS5 + 向量）

发送 ──> ChatOrchestrator ──> PromptAssembler ──> llama.rn ──> 流式回复
         │                                                            │
         └───────────────────────────────> messages（落库，待提取）<──┘

应用退到后台 ≥ 60 s（充电中或电量 > 30%）
│
▼
AutoDreamScheduler ──> BackgroundDreamer（持 ResourceMutex 后台锁）
│
├──> FactStore      事实 / 冲突覆写 / 锁定 / 待确认
├──> EpisodicStore  情景胶囊 + 向量 / FTS 混合索引
└──> TriggerStore   未来事件 ──> 到期卡片
```

## 快速开始

要求：

- Node.js ≥ 22.11.0（`package.json` 的 `engines`；RN 0.89 / op-sqlite / llama.rn 需要）
- JDK 17、Android SDK（compileSdk / targetSdk 37、minSdk 24）
- NDK 28.2.13676358、CMake 3.30.5（编译 llama.cpp 与 op-sqlite 原生代码）

```bash
npm install

# 构建 debug APK（需要已配置 Android SDK）
cd android && ./gradlew assembleDebug

# 或安装到已连接设备 / 启动 Metro
npm run android
```

也可以直接用 Android Studio 打开 `android/` 目录构建运行。

release 构建需要签名：在 `android/keystore.properties`（该文件不入库，需在本地自行创建）中填写 `storeFile` / `storePassword` / `keyAlias` / `keyPassword`，或设置 `MNEMO_KEYSTORE_FILE`、`MNEMO_KEYSTORE_PASSWORD`、`MNEMO_KEY_ALIAS`、`MNEMO_KEY_PASSWORD` 环境变量。构建会按 ABI 拆分 APK，并额外产出一个 universal APK；缺少签名配置时 release 构建会直接失败，不会回退到 debug keystore。

## 测试与检查

```bash
npm test -- --runInBand   # Jest 三个项目：core（Node）、app（RN）、platform（RN）
npm run test:core         # 只跑纯 TS 记忆内核
npm run typecheck         # tsc --noEmit
npm run lint              # eslint .
```

`core` 项目运行在 Node 环境，用 `better-sqlite3` 代替 op-sqlite；`app` 与 `platform` 使用 React Native 的 Jest preset。CI 有两个 workflow：

- `.github/workflows/ci.yml`：push 到 main 与 PR 时跑 typecheck / lint / test（Node 22）。
- `.github/workflows/android.yml`：实际编译 debug APK 并上传 artifact，安装固定版本的 SDK / NDK / CMake；首次构建要为各 ABI 编译原生代码，耗时较长。

## 模型与数据

- 对话模型与嵌入模型都以 GGUF 形式按需从 Hugging Face 公开仓库下载：
  - 对话模型：`prithivMLmods/Qwen3.5-abliterated-MAX-AIO-GGUF`
  - 嵌入模型（可选）：`CompendiumLabs/bge-small-zh-v1.5-gguf`
- 下载文件保存在应用私有目录 `files/models`，不会写入 `/sdcard` 或 `/data/local/tmp`；归档导出写在应用私有 `files/exports`。
- **除用户主动触发的模型下载外，应用没有任何网络上传或遥测**：对话、事实、情景记忆、向量与导出文件都只在本机。`INTERNET` 权限仅用于上述下载。
- 嵌入模型是可选的：未下载或加载失败时，情景检索自动退化为 FTS，记忆不会丢失。

## 已知边界

- 仅支持 Android；仓库中没有 iOS 工程。
- 后台提炼是**进程内**调度：只在应用进程存活、退到后台时运行，不依赖 WorkManager 或系统级后台任务，进程被系统杀掉后不会再唤醒。
- 使用 abliterated / uncensored 系列模型，其输出可能与通用模型的风格和边界不同，详见下方免责声明。
- 没有账号体系、云同步或插件系统；所有能力以本仓库代码为准。

## 许可证

本项目以 [Apache-2.0](LICENSE) 许可证发布，Copyright © 2026 SerialNumber9。

模型权重不随本仓库分发。下载的 GGUF 模型遵循其各自 Hugging Face 仓库声明的许可证，使用时请以对应仓库为准。

## 免责声明

- 模型输出由本地推理生成，可能不准确、不完整或过时，不构成医疗、法律、金融等任何专业建议。
- 本项目使用 abliterated / uncensored 模型，其输出内容与安全边界由使用者自行判断并承担相应责任。
