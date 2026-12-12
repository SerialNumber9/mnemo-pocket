# 当前人设（active persona）：单一来源与切换

> 目标：把"当前 persona"从一个编译期常量变成**持久化、单一来源**的事实，并给出唯一
> 的切换入口。切在生成中或后台提炼中一律拒绝。

## 1. 存储：`app_settings`（schema v3）

`src/core/db/schema.ts` 的 migration 3 新增：

```sql
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
```

`src/core/memory/appSettings.ts` 提供极薄的 `AppSettingsStore`：`get(key)` 与
`set(key, value)`，后者用 `INSERT OR REPLACE`，一个 key 永远只有一行。

### 升级路径

migration 3 只在**升级库恰好有一个人设**时写入 `active_persona_id`：

```sql
INSERT OR IGNORE INTO app_settings (key, value, updated_at)
SELECT 'active_persona_id', id, ... FROM personas
WHERE (SELECT COUNT(*) FROM personas) = 1;
```

为什么不是"最近更新的那个人设"：`personas.updated_at` 会被每次抽取刷新
（`src/core/extraction/apply.ts`），后台一跑就会漂移，按它挑等于随机。多 person 的老库
本来一直用默认人设，交给解析器回退即可，与历史行为一致。新装库此时 `personas` 为空，
没有可指向的对象，由解析器在 `ensureDefault()` 之后写入。

## 2. 解析：`resolveActivePersona`（唯一读入口）

`src/core/memory/activePersona.ts`：

1. 记录存在且 persona 还在 → 直接返回，**不写库**。
2. 记录存在但 persona 已不存在（删库/换档）→ `ensureDefault()` 并改写记录。
3. 记录不存在 → `ensureDefault()` 并写入。

默认 persona 的具体 id 只在 `PersonaStore.ensureDefault()` 内部使用；解析器不感知它。
除切换外的代码一律**不要**再直接引用默认 id 常量。

## 3. AppContext：一个 active 状态，其余派生

- `personaIdRef` 只由 active persona 驱动（初始解析设置；切换时更新），不再由 `persona`
  对象派生，避免"对象换了 id 没换"的中间态。
- `refreshState` 读 `personaIdRef.current`（为 null 时直接返回），并额外拉 `personas.list()`
  供检查器显示切换列表。
- `ForegroundDrain.hasBacklog`、`runDreamNow`、`ChatOrchestrator` 构造参数全部用 active id。
- `AppRuntime` 暴露 `activePersonaId`、`personas`、`switchPersona(id)`。

## 4. `switchPersona`：权威检查在这里

`SwitchResult`：

```ts
type SwitchResult =
  | { ok: true; persona: Persona }
  | { ok: false; reason: 'not_ready' | 'generating' | 'background_busy' | 'same_persona' | 'unknown_persona' };
```

顺序：

1. stores 未就绪 → `not_ready`
2. 目标 id 就是当前 → `same_persona`（不写库、不重建）
3. `orchestrator.isGenerating` → `generating`
4. `mutex.acquireForeground()` 失败（后台 dream 持有引擎）→ `background_busy`
5. 成功路径：确认目标存在（否则 `unknown_persona`）→ 写 `app_settings` → 重建
   `ChatOrchestrator` 并 `dispose()` 旧实例 → `drain.reset()` / `autoDream.reset()` →
   更新 ref/state → `refreshState()`
6. 无论成败释放前台锁

**为什么检查必须在这里**：检查器的 `disabled` 依赖重渲染，而 `mutex.current` 不是响应式的。
把检查放进 `switchPersona`，按钮长什么样都拦得住。

### 切换时不动引擎

`switchPersona` 里没有任何 `load` / `unload` / `clearCache`。KV 清理属于**下一次回复**：
`ChatOrchestrator` 发现 persona 变了才清。这样切换本身不碰引擎，也就不会和后台提炼抢。

### 三处状态重置

- **会话消息**：`refreshState` 重拉 `messages.recent(activeId, 50)`、`facts.listValid`、persona。
- **prefetcher 缓存**：随旧 orchestrator 实例一起丢弃（`dispose()`），所以必须真的 dispose。
- **drain / autoDream 退避**：`ForegroundDrain.reset()`（清 `lastDrainAt`/`lastDeniedAt`）与
  `AutoDreamScheduler.reset()`（`retryDelayMs` 回最小值、`cycleCount` 归零、`lastSkip` 置空）。
  **这是预期行为**：积压属于 persona，旧 persona 刚跑完不代表新 persona 处理过。切换后下一次
  回到前台会立刻跑一轮（若新 persona 有积压）。`reset()` 不取消已排定的 timer，也不打断在跑的
  tick（切换时 mutex 已确认没有 dream 持有）。

## 5. KV 隔离：`clearCache`

没有这条，切换会**静默串味**。旧逻辑只在目标 persona 有 `kvSnapshotPath` 时才
`loadSession`；目标没有快照时整段跳过，引擎里留着上一个 persona 的 KV，下一次 `complete`
带着它继续。

现在 `ChatOrchestrator` 的规则是：

- `engine.loaded && kvWarmPersonaId !== personaId` 时：
  1. `engine.clearCache?.()`（隔离，失败吞掉）；
  2. 若 persona 有快照，`loadSession`（失败吞掉）；
  3. **无论成败**都设 `kvWarmPersonaId = personaId`。

因此：

- 同一 persona 的连续回复不进这个分支 → `clearCache` 不调用，Zone A 快照加速保留。
- 换 persona 只清一次。
- `loadSession` 失败也不会让后续每次回复都重复 `clearCache`。

`InferenceEngine` 把 `clearCache` 声明为可选方法；`LlamaEngine` 实现为
`ctx?.clearCache()`，`SwitchingInferenceEngine` 透传，`MockInferenceEngine` 空实现。

## 6. UI

- **记忆检查器**新增「人设」子页：列出全部 persona（名称 + id），当前项带「当前/使用中」
  标记，其余可点「切换」。`switchPersona` 返回失败时用 `Alert` 给出中文原因。
- 该页所有查询（episodic / uncertain / locked / export / history / userEdit）都用
  `activePersonaId`；为 null 时**不发查询**，导出提示"记忆库尚未就绪"。
- 导入摘要含新增人设时，旁边出现「查看人设 (N)」链接跳到该子页。**导入不切换 active。**
- **聊天屏**只把 `listDueReady` 换成 `activePersonaId`（null 时不查），不加切换入口。

## 7. 已知限制

- **headless（进程被杀后的后台抽取）固定用默认 persona**，不读 active。原因与取舍见
  `docs/background-extraction-scheduling.md` §6.2.1：新进程没有"当前 persona"概念；非默认
  persona 的积压会推迟到下次前台返回，由 `ForegroundDrain`（现按 active persona）消化。
- 一次只有一个 active persona；不做多 persona 并行前台。
- 归档格式不变（`ImportSummary` 不动）。
