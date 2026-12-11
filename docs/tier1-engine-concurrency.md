# Tier 1 前后台共享引擎并发评估

> 结论：Tier 1 前台聊天与后台提炼**共用同一个 `LlamaEngine`**，`ResourceMutex` 已保证两者不会同时访问引擎（不会 OOM / 不会并发推理）。原实现的实际缺陷不是“同时占用”，而是**手动/强制提炼运行期间，前台发送会立即抛错** `Background extraction is active; retry shortly`，在低端机上等同于用户点击发送失败。本分支为此增加了**前台优先的可中断让出**：发送时请求让出、`engine.stop()` 中止进行中的提炼、提炼在步骤间检查并放弃本轮（消息保持未提取，稍后重试）。

## 代码证据

- 单个引擎实例：`AppProvider` 用 `useMemo` 创建 `SwitchingInferenceEngine`，并同时注入 `ChatOrchestrator` 与 `BackgroundDreamer`（[AppContext.tsx](../src/ui/context/AppContext.tsx)）。
- 资源互斥：`ResourceMutex` 三态 `none|foreground|background`；`acquireForeground()` 在后台持有时返回 `false`（[resourceMutex.ts](../src/core/runtime/resourceMutex.ts)）。
- 提炼持锁时间：`BackgroundDreamer.run` 在整个提取 + 触发预计算期间持有后台锁，`finally` 才释放（[dreamer.ts](../src/core/extraction/dreamer.ts)）。
- Tier 1 模型复用：`TIERS[1].sharedModel = true`，前后台均为 `q08b`（[tiers.ts](../src/core/device/tiers.ts)）。

## 影响判断

- **正常后台窗口（App 退后台 > 60s 且充电/电量 > 30%）**：此时无前台聊天，互斥无副作用。自动后台任务本身不构成聊天退化。
- **手动“整理记忆”按钮**：`runDreamNow()` 使用 `force: true`，可在 App 活跃、用户正在聊天时触发。一次提炼 = 1 次 384-token JSON 提取 + 最多 3 次 80-token 预计算，ART 低端机解码约 30–40 t/s，整个周期可达数秒到十几秒。原行为下这段时间内**每一次发送都会失败**，影响显著。
- 因此判定为**需要修复**，而非仅记录风险。

## 修复后的行为与边界

- 发送/重新生成先尝试直接获取前台锁；失败则 `mutex.requestForeground()` 并 `engine.stop()` 中止当前生成，最多等待 2s（可通过 `SendOptions.waitForBackgroundMs` 调整）。
- 提炼在 3 个检查点让出：模型加载前、提取返回后（丢弃部分结果）、每个触发预计算之间。让出时返回 `skippedReason: 'preempted'`，**不写入部分事实、不标记消息已提取**。
- 若 2s 内后台仍未让出（例如正在写库），发送仍会抛错；这是有意的上界，避免无限等待。
- 正常完成路径不变：无前台请求时行为与之前完全一致。

## 可观测指标

- `DreamReport.skippedReason === 'preempted'`：提炼被聊天打断的次数。
- `ChatOrchestrator` 的发送耗时（`SendResult.ttftMs`）在提炼期间的分布：修复前为恒定失败，修复后应接近正常 TTFT。
- `mutex.current` 在任意时刻只能为 `none|foreground|background` 之一，可用于断言无重叠。
- 回归测试见 [engineConcurrency.test.ts](../src/core/__tests__/engineConcurrency.test.ts)：覆盖“聊天打断强制提炼且不重复写入”“无打断时提炼正常完成”“已请求前台时跳过模型切换”“真实推理错误仍向上抛出”。

## 未改动 / 后续建议

- 未引入独立后台引擎进程：Tier 1 的约束就是内存不足以常驻两个模型，独立引擎会破坏规格 §3.2 的内存上限，不建议。
- 若后续需要“提炼不中断”，可在设置中提供“整理时暂停聊天”的显式选项，而不是让发送静默失败。
