# 后台提炼的进程级调度评估（RN 0.89 + 新架构）

> 结论：**有条件可行**。RN 0.89 的 `HeadlessJsTaskService` 在新架构（bridgeless）下会复用
> `ReactApplication.reactHost` 单例并调用 `reactHost.start()` 在无 UI 进程里起 JS —— 这与本项目
> `MainApplication` 的写法完全匹配，且 `loadReactNative(this)` 在 `Application.onCreate` 中执行，
> WorkManager 拉起进程时同样会先走它，SoLoader / feature-flag 顺序有保证。"条件"是：WorkManager
> 依赖与初始化、Worker→Service 的后台启动限制、debug 构建无 bundle 三件事都只能靠 CI / 真机验证，
> 本机无法证实。因此本分支只落地**默认不生效的空 worker 骨架**，接线动作全部列为下一步。

评估范围：对照本仓库锁定的 RN 0.89.0（`package.json`）、`newArchEnabled=true`
（`android/gradle.properties`）、AGP 9.2.1 / Gradle 9.4.1 / Kotlin 2.3.21
（`android/build.gradle`、`android/gradle/wrapper/gradle-wrapper.properties`、
`node_modules/react-native/gradle/libs.versions.toml`），所有 Android 侧论断均取自
`node_modules/react-native/ReactAndroid` 的本地源码。凡本地代码无法证实的平台行为一律标注
**[未验证假设]**。

## 1. 现状：提炼只在进程存活的后台窗口运行

- 提炼管线 `BackgroundDreamer`（`src/core/extraction/dreamer.ts`）：锁内取
  `listUnextracted(personaId, 30)`（`src/core/memory/messageStore.ts`）→ 一次 384-token
  JSON 提取 → 最多 3 次 80-token 触发预计算，全程受 `ResourceMutex` 前后台互斥约束
  （`src/core/runtime/resourceMutex.ts`）。
- 调度 `AutoDreamScheduler`（`src/core/extraction/autoDream.ts`）：**只**响应
  `AppState` 变化（`src/ui/context/AppContext.tsx` 中的 `AppState.addEventListener` → `autoDreamRef.current?.handleAppState`）。进入后台等 60s grace
  （`BACKGROUND_GRACE_MS`，`src/core/runtime/resourceMutex.ts`），电量/充电门控（`MIN_BATTERY = 0.3`），
  skipped 后指数退避（60s→300s），完成后最多再排 5 轮 drain。
- 它明确不使用任何后台任务 API：进程被杀（冻结后回收）时本轮提炼中断，剩余 backlog
  （`messages.extracted = 0` 的行）要等到**下一次进程存活的后台窗口**才被消费。这正是
  "进程级调度"想补的洞：设备长期闲置（用户几天不打开 App）时，backlog 无限积压。

## 2. WorkManager periodic（15 分钟）能否在进程被杀后启动 JS

### 2.1 启动链（逐环对照本地源码）

WorkManager 的 `SystemJobService` 跑在应用主进程里 **[未验证假设：本机没有 work-runtime
源码/AAR 可读；"job 在 app 进程内执行、拉起即先走 Application.onCreate"是 WorkManager 的设计
约定，无法从本地仓库证实]**。假设成立，则链路为：

1. **进程创建 → `MainApplication.onCreate`**（`android/app/src/main/java/com/mnemopocket/MainApplication.kt`）
   调用 `loadReactNative(this)`。该函数是构建期生成的
   `com.facebook.react.ReactNativeApplicationEntryPoint.loadReactNative`，内容为
   `SoLoader.init(context, OpenSourceMergedSoMapping.INSTANCE)` + 新架构时
   `DefaultNewArchitectureEntryPoint.load()` + edge-to-edge flag
   （`node_modules/@react-native/gradle-plugin/react-native-gradle-plugin/src/main/kotlin/com/facebook/react/tasks/GenerateEntryPointTask.kt` 的 `generatedFileContentsTemplate`，
   `IS_NEW_ARCHITECTURE_ENABLED` 由 gradle-plugin 在 `AgpConfiguratorUtils.kt` 的
   `configureBuildConfigFieldsForApp` 中固定为 `true`）。**任何**进程启动（含 WorkManager 拉起）都先执行它，
   因此 headless 场景下 SoLoader 与 feature flags 的初始化顺序天然满足。
2. **Worker 触发 headless service**：`HeadlessJsTaskService.onStartCommand` 读取
   `getTaskConfig(intent)` 后调用 `startTask(config)`
   （`node_modules/react-native/ReactAndroid/src/main/java/com/facebook/react/HeadlessJsTaskService.kt`），
   `startTask` 先 `acquireWakeLockNow`（PARTIAL_WAKE_LOCK，`HeadlessJsTaskService.kt`），
   再在 `reactContext == null` 时走 `createReactContextAndScheduleTask`。
3. **新架构分支直接复用 ReactHost 单例**：`createReactContextAndScheduleTask` 在
   `ReactNativeNewArchitectureFeatureFlags.enableBridgelessArchitecture()` 为 true 时
   `checkNotNull(reactHost)` → `reactHost.addReactInstanceEventListener(...)` →
   `reactHost.start()`（`HeadlessJsTaskService.kt` 的 `createReactContextAndScheduleTask`）。其中 `reactHost` 取自
   `(application as ReactApplication).reactHost`（`HeadlessJsTaskService.kt` 的 `reactHost` getter）。
   本项目 `MainApplication` 正是 `Application(), ReactApplication`，`reactHost` 为
   `by lazy { getDefaultReactHost(...) }` 的单例（`android/app/src/main/java/com/mnemopocket/MainApplication.kt` 的 `reactHost`），headless
   service 拿到的就是前台用的同一个 host —— JS bundle、native modules、`MnemoDevice` /
   `MnemoDownload` 包全部复用，不需要第二个实例。
4. **`reactHost.start()` 在无 Activity 时可用**：`ReactHostImpl.start()` = 在后台线程执行
   `getOrCreateStartTask()`（`ReactAndroid/src/main/java/com/facebook/react/runtime/ReactHostImpl.kt`），
   其核心 `getOrCreateReactInstanceTask()` 创建 `BridgelessReactContext` 与 `ReactInstance`
   并 `instance.loadJSBundle(bundleLoader)`（`ReactHostImpl.kt`）。
   整个过程不要求 Activity 存在；`onHostResume` 只会由 Activity 侧调用
   （`ReactDelegate.onHostResume`，`ReactAndroid/src/main/java/com/facebook/react/ReactDelegate.kt`），
   headless 场景 lifecycle 停在 `BEFORE_CREATE`
   （`ReactLifecycleStateManager.kt` 的 `state` 初值 + `common/LifecycleState.kt`）。
5. **任务派发给 JS**：context 初始化完成后 ReactHost 触发
   `onReactContextInitialized` 监听器（`ReactHostImpl.kt` 的 `lifecycleUpdateTask`），headless service 在其中
   `invokeStartTask` → `HeadlessJsTaskContext.startTask(config)`，最终通过
   `AppRegistry.startHeadlessTask(taskId, taskKey, data)` 进入 JS
   （`jstasks/HeadlessJsTaskContext.kt` 的 `startTask`，`modules/appregistry/AppRegistry.kt` 的 `startHeadlessTask`）。
   JS 侧由 `AppRegistry.registerHeadlessTask(taskKey, provider)` 注册的 provider 执行
   （`node_modules/react-native/Libraries/ReactNative/AppRegistryImpl.js` 的 `registerCancellableHeadlessTask`），
   Promise 完成后经 `HeadlessJsTaskSupport` turbo module `notifyTaskFinished` 回到 native
   （`AppRegistryImpl.js` 的 `startHeadlessTask`；该 module 在新架构 core 包中注册：
   `runtime/CoreReactPackage.kt` 在 `@ReactModuleList` 和 `getModule` 中引用 `HeadlessJsTaskSupportModule`）。
6. **前台互斥检查不会拦截**：`HeadlessJsTaskContext.startTask` 只在
   `lifecycleState == RESUMED && !isAllowedInForeground` 时抛错
   （`HeadlessJsTaskContext.kt` 中 `startTask` 的 `check`）；headless 下 lifecycle 是 `BEFORE_CREATE`，不拦截。

### 2.2 超时语义：本地源码与"常见说法"不符

社区常说的 "30s / 10min 超时" 在 RN 0.89 源码中**不存在**。唯一的超时机制是
`HeadlessJsTaskConfig.timeout`（默认 0 = 无超时，`jstasks/HeadlessJsTaskConfig.kt`），
由 `HeadlessJsTaskContext.scheduleTaskTimeout` 在 UI 线程上调度 `finishTask`
（`HeadlessJsTaskContext.kt` 的 `startTask` → `scheduleTaskTimeout`）。也就是说：超时时长完全由我们自定义的
`HeadlessJsTaskService` 子类在构造 config 时决定。提炼一轮（模型换载 + 一次 384-token 生成
+ 最多 3 次 80-token）在低端 ART 上可达数十秒到分钟级，config 应给足（如 10 分钟），且
`timeout` 到点只是 `finishTask`（移除任务并停 service，`HeadlessJsTaskService.kt` 的 `onHeadlessJsTaskFinish`
在 `activeTasks` 清空后 `stopSelf()`），并不等于"任务被强制安全中止"——JS 侧不再收到通知，
所以**必须在 JS 任务里自己做墙钟预算**，超时只作为兜底。

另外 `onStartCommand` 返回 `START_REDELIVER_INTENT`（`HeadlessJsTaskService.kt`）：
service 被系统杀死后 intent 会重投，配合 `HeadlessJsTaskContext` 的 retry 机制
（`notifyTaskRetry`，`modules/core/HeadlessJsTaskSupportModule.kt`）语义是"尽力重跑"，
对提炼幂等（消息未标记 extracted 就会重试）是友好的。

### 2.3 电池 / Doze

- **[未验证假设]** WorkManager periodic 在 Doze 深眠下被推迟、实际执行频率不可保证
  （15 分钟只是下限，`PeriodicWorkRequest` 的最小间隔约束同样是平台文档行为，本地无法读
  work-runtime 源码证实）。这是采用该路线的固有代价：触发时机不可控。
- Android 12+ 前台服务限制不适用于本路线：worker 与 headless service 均非 FGS。
- 电量门控不必新写：JS 侧现有 `MnemoDevice.getPowerState`
  （`android/app/src/main/java/com/mnemopocket/MnemoDeviceModule.kt` 的 `getPowerState`，静态
  `ACTION_BATTERY_CHANGED` sticky 广播读取）+ `ResourceMutex.canRunBackground`
  （`src/core/runtime/resourceMutex.ts`）在 headless JS 里同样可用——但注意 headless 进程里
  `ResourceMutex` 是全新实例，phase 为 `active`，**必须先把 phase 置为 background**
  （或为 headless 任务绕过 grace 语义）才能通过 `canRunBackground`，见 §6 安全边界。

### 2.4 debug 构建的 bundle 陷阱

debug 构建（`debuggableVariants` 默认含 `debug`）不打 JS bundle，`reactHost` 在
`useDevSupport && allowPackagerServerAccess` 时先探测 Metro（`ReactHostImpl.kt` 的 `jsBundleLoader`）：
Metro 在跑则从服务器拉 bundle，否则回落到 asset loader（`defaults/DefaultReactHost.kt` 中 `JSBundleLoader.createAssetLoader`
构造的 `assets://index.android.bundle`）。debug APK 没有这个 asset → headless 起不来 JS。
**这只影响开发构建**：release APK 内置 bundle，路径成立。真机验证必须用 release 构建或
`debugOptimized` 以上变体。

### 2.5 Worker→startService 的启动限制

**[未验证假设]** 从 `Worker.doWork()` 里 `context.startService(...)` 启动 headless service
在 JobScheduler 执行窗口内通常被允许（job 执行期间应用持有临时白名单），但这属于平台行为，
本地无源码可证。替代方案是 Worker 直接实现调度逻辑而不经 Service（自己持
`HeadlessJsTaskContext`），但那要复刻 `startTask` 的 UI 线程断言与 wakelock 语义，风险更高。
保守结论：**首选仍是在 `doWork()` 里 `startService` 一个自定义 `HeadlessJsTaskService` 子类**，
真机验证失败再考虑直接调用 `HeadlessJsTaskContext` 的方案。

## 3. Expo background-task：不适用

本仓库不是 Expo 项目：`package.json` 的 dependencies / devDependencies 没有任何 expo 包，
只有 `react-native` 0.89.0、`@op-engineering/op-sqlite`、`llama.rn`、
`react-native-safe-area-context`；`android/` 是手写的裸工程（自维护
`MainActivity.kt` / `MainApplication.kt` / manifest，无 prebuild / config plugins）。
Expo 的 background-task API 依赖 expo 运行时与 `expo-task-manager` 注册机制，在裸 RN 工程
里既无宿主也无依赖来源。**结论：不适用**，无需进一步评估。

## 4. 替代路线：现状 + 回前台/充电补跑增强

不加进程级调度，增强现有 in-process 路线：

- **回前台补跑**：App 回前台时若 `listUnextracted` 非空且引擎空闲，在用户无感的间隙
  （或提示后）补一轮 drain。现状下 `runDreamNow` 已有手动入口
  （`src/ui/context/AppContext.tsx` 定义 `runDreamNow`，`src/ui/screens/ChatScreen.tsx` 的 `triggerDream` 调用它），只差"检测到 backlog 时自动建议/执行"。
- **充电时放宽（已实现）**：`canRunBackground` 的 `charging` 短路
  （`src/core/runtime/resourceMutex.ts` 的 `power.charging`）不变；`AutoDreamScheduler` 另加三个**只影响延迟**的参数，
  插电时退避更快、有进展的会话可持续轮转：
  - `chargingMaxRetryMs`（默认 60s）：充电时跳过 tick 的重试上限。跳过路径先在充电态把
    `retryDelayMs` 重置回 `minRetryMs`（插电前可能已爬到 300s 顶格），此后充电档恒定 60s
    重试（本次延迟 60s、下一档 `min(60s×2, 60s)` 仍是 60s），不会出现 120s。
  - `chargingMinIntervalMs`（默认 30s）：充电且本轮有进展时，完成轮次之间的间隔。每轮
    `dreamer.run` 本身受 30 条消息上限约束，30s 间隔不会让引擎变成常驻负载；每轮仍重新过
    `canRunBackground`，中途拔电且电量 ≤0.3 会在下一轮被拦下并回落到不充电档。
  - `maxChargingCycles`（默认 60 轮）：充电且有进展时的轮次上限，**有意有界**，防止
    dreamer 出错时整夜空转；到顶后停，下次新的 background 会话或 `reset()` 重新获得预算
    （与 `maxCycles` 同一语义）。
  - **生效时机**：充电不产生 AppState 事件，因此插电不会缩短已排定的 timer，也不会立即触发
    一轮；充电态只在"下一次计算延迟"时生效。已排定的 timer 原样到期（与 `reset()` 不取消
    timer 同一条）。不充电时 `minRetryMs` / `maxRetryMs` / `minIntervalMs` / `maxCycles`
    的默认值与行为逐字节不变。
  - **停摆修复**：此前 `afterTick` 在 `cycleCount >= maxCycles`（默认 5）后不再排任何 tick，
    而 `cycleCount` 只在新 background 会话或 `reset()` 时归零——充电过夜跑满 5 轮后即使仍有
    大量积压也永远不动。充电档用更大的 `maxChargingCycles` 承接有进展的会话，同时保留有界
    兜底。

### 权衡表

| 维度 | WorkManager periodic + headless | 现状增强（回前台/充电补跑） |
| --- | --- | --- |
| 进程被杀后自愈 | 设计上可（本文评估为有条件可行，待真机） | 不可能：进程死即停，等下次回前台 |
| 触发时机 | 不可控：15min 下限 + Doze 推迟 **[未验证假设]** + 厂商省电干预 | 可控且即时：进后台 60s 即跑 |
| 互斥/电量语义 | headless 进程里 `ResourceMutex` 为新实例，grace/phase 需重新建模（§6） | 已实现且有 273 条测试覆盖 |
| 每次唤醒成本 | 加载 Hermes + 整个 JS bundle + 全部 native modules（即使无 backlog 也发生；WorkManager 无法先查 DB 再决定起不起 JS——除非 worker 只做 log 探测） | 进程本来就在，零额外加载 |
| 工程成本 | 自定义 `HeadlessJsTaskService` 子类 + manifest 注册 + JS `registerHeadlessTask` 接线（会与 rss-refresh 抢 `AppContext.tsx`） | 零新依赖，改动集中在 autoDream/dreamer |
| 主要风险 | Worker→Service 后台启动限制 **[未验证]**；debug 无 bundle；超时语义要自建 | 长期闲置 + 不充电 + 不打开 App 的设备永远不补跑 |
| 适合场景 | 充电闲置过夜的手机 | 大多数真实使用模式（陪伴类 App 高频回前台） |

注意权衡表第 4 行的推论：**如果 worker 只是空 tick（本骨架现状），WorkManager 路线没有
任何收益**——它只有配合"worker 里判断 backlog 再起 headless JS"才有意义，而 backlog 判断
在 native 层没有现成通路（DB 在 JS/op-sqlite 层）。完整的 WorkManager 方案必须接受
"每次 tick 都可能白起一次 JS 运行时"的代价，或先把 backlog 查询下沉到 native（大改）。

## 5. 结论与下一步

**结论：有条件可行。** 技术链路在 RN 0.89 本地源码中逐环成立（§2.1），未决条件：

1. ~~依赖解析与 manifest 合并~~ **已验证**：android.yml run 48908337932（commit 69432d2）
   completed/success，`androidx.work:work-runtime-ktx:2.9.1` 在 AGP 9.2.1 / Gradle 9.4.1 /
   compileSdk 37 组合下解析通过，manifest 未报 InitializationProvider 冲突，Assemble debug APK
   与 Upload 两步均 success（21 分钟）。
2. Worker→`startService(headless)` 在目标机型的后台启动限制表现（§2.5）。**[未验证，第一优先级]**
3. release 构建下 headless 起 JS 的端到端行为（§2.4 的 debug 陷阱绕开）。**[未验证]**

### 真机验证清单（通过后才算接线完成）

- [ ] **第一优先：`DreamWorker` 的 `startService(DreamHeadlessService)` 在 Android 8+ 后台
      限制下是否真能起来**（可能抛 `IllegalStateException` 被静默吞掉，见 §6.1 末）。若不行，
      走备选方案（`CoroutineWorker` + `setForeground` / `JobService`）。
- [ ] `adb shell dumpsys jobscheduler | grep -A5 mnemo-dream`：周期任务已注册，next-run 合理。
- [ ] `adb shell am force-stop com.mnemopocket` 后锁屏静置 ≥ 1 小时（充电），观察
      `adb logcat -s MnemoDreamWorker:V` 是否按期出现 "periodic tick"。
- [ ] Doze 下（`adb shell dumpsys battery unplug` + 深眠）tick 被推迟到什么程度（记录实测间隔）。
- [ ] 实现 `DreamHeadlessService` 后：force-stop 进程 → tick → 确认
      `ReactNativeJS:V` 日志出现 headless 任务执行、结束后进程回收（`adb shell pidof`）。
- [ ] release 构建跑通上述全部（debug 构建的预期失败见 §2.4）。
- [ ] headless 任务执行期间前台来电（重新打开 App）：确认引擎互斥不把前台阻塞超过现有 2s 让出预算。

### CI 上应观察什么（android.yml / `:app:assembleDebug`）

- `androidx.work:work-runtime-ktx:2.9.1` 是否成功解析（google maven 仓库已由 RN gradle
  plugin 配置，`@react-native/gradle-plugin/.../DependencyUtils.kt` 的 `configureRepositories` → `repositories.google`）。
- manifest merger 是否报 provider 冲突（work-runtime 依赖 androidx.startup 注入
  InitializationProvider——本机无法验证合并结果，若 CI 报冲突需改为 `Configuration.Provider`
  手动初始化并移除 provider）。
- `:app:compileDebugKotlin` 是否编译通过（本地无 Android SDK，Kotlin 完全依赖 CI 验证）。

### 依赖版本依据

`androidx.work:work-runtime-ktx:2.9.1`：RN 0.89 的版本目录（
`node_modules/react-native/gradle/libs.versions.toml`，104 行）与全部传递依赖里**不存在**
androidx.work（已全文检索 `node_modules`），无既有版本可复用；2.9.1 是 2024 年中的稳定版，
minSdk 14+ / compileSdk 34+，与本项目 minSdk 24 / compileSdk 37 兼容面最大。**标注：版本与
AGP 9.2.1 的兼容性未经本地验证，待 CI**；若 CI 失败可降级到 2.8.x 或改用 non-ktx 的
`work-runtime`。

### JS 侧接线（已落地，见 §6.1）

早期评估里的示例（在 `registerHeadlessTask` 里直接 `openDB`、不设开关）已被真实实现取代：
注册常驻、执行由开关控制，且所有重依赖惰性 require。细节见 §6.1。

## 6. 安全边界（同时写进代码注释）

- **原生 worker / service**：绝不读写记忆 DB、绝不做网络访问。`DreamWorker` 只按开关决定是否
  启动 `DreamHeadlessService`，`DreamHeadlessService` 只提供 `HeadlessJsTaskConfig`。
- **JS headless 任务**（`src/platform/headlessDreamTask.ts`）：只在**情形 B**（App 运行时未在册）、
  且依次通过 **开关 / 积压 / 模型 / 电量** 四道门之后，才加载**后台** GGUF，跑完一轮立即
  `engine.unload()`。不做网络。
- **情形 A（App 运行时在册）一律 no-op**：App 存活时 `AutoDreamScheduler` + `ForegroundDrain`
  已在做同一件事，headless 再插一脚会在同一 DB 上出现两条提炼链、mutex 的 background holder
  被两边反复进出。判别依据是 `getAppDreamRuntime() !== null`。
- **共享 memory driver 不得 close**：`openMemoryCore()` 的 `memoryDriver` 是模块级缓存，同一
  进程里 AppProvider 随后会拿到同一个 driver。情形 B 只 close 自己那条只读探测连接。

### 6.1 实现说明（分支 `shou/headless-dream`）

- **Task key / 注册**：`index.js` 里
  `AppRegistry.registerHeadlessTask('MnemoDream', () => runHeadlessDreamTask)`。task provider
  返回**函数**，native 调 `taskProvider()(data)`。注册常驻（无 service 触发就永不执行），执行受
  `HEADLESS_DREAM_ENABLED` 控制。
- **Service**：`android/app/src/main/java/com/mnemopocket/dream/DreamHeadlessService.kt`，继承
  `com.facebook.react.HeadlessJsTaskService`（**不在 `jstasks` 包下**）；config 用
  `com.facebook.react.jstasks.HeadlessJsTaskConfig` + `com.facebook.react.bridge.Arguments`。
- **两层开关**：Kotlin `DreamScheduler.ENABLED = false` + JS
  `HEADLESS_DREAM_ENABLED = false`（`src/platform/headlessDreamTask.ts`）。两者必须同时翻；
  跨语言没有单一真源，这是已知代价。`MainApplication.onCreate` 里的
  `if (DreamScheduler.ENABLED) DreamScheduler.schedule(this)` 是唯一调用点。
- **10 分钟超时**：`HeadlessJsTaskConfig(..., 10 * 60_000L, true)`。默认 0 = 不超时，一次卡住的
  提炼会永远摁住 React 实例。任务正常结束后进程仍留着 ReactHost，交给系统回收即可——这不是泄漏。
- **`isAllowedInForeground` 必须是 `true`，不能是 `false`。** RN 的
  `HeadlessJsTaskContext.startTask` 用 `check()`：App 处于 `RESUMED` 且 flag 为 false 时直接抛
  `IllegalStateException`，且抛在 UI 线程 → **进程崩溃**，不是"任务被拦住"。前台不做重活完全
  由 JS 的情形 A（注册表非空即 return）执行，native flag 在 RN 里是断言不是门。**把 flag 改成
  false 会崩。**
- **`WAKE_LOCK` 权限必须显式声明**：`HeadlessJsTaskService.startTask` 第一句就
  `acquireWakeLockNow`，`PARTIAL_WAKE_LOCK` 直接 `acquire()`，无权限检查、无 catch；缺权限 →
  `SecurityException` → 崩。`AndroidManifest.xml` 已显式写了
  `<uses-permission android:name="android.permission.WAKE_LOCK" />`，不赌 work-runtime 的 AAR。
- **情境 A/B 与闸门**（`src/platform/dreamRuntime.ts`）：`beginHeadlessRuntime()` 返回 finish 或
  `null`。判定顺序写死在 `src/core/extraction/headlessDream.ts`：`disabled`（不碰闸门）→
  取闸门（`null` 即 `already_running`，不释放别人的）→ `app_runtime_present` → 只读积压探测 →
  模型门 → 电量门 → 跑一轮。取过闸门的路径都在 `finally` 释放。
- **只读探测的 WAL 注意**：积压探测用 `open({ readOnly: true, failOnCreate: true })`，跑
  `SELECT 1 FROM messages WHERE persona_id = ? AND extracted = 0 LIMIT 1`（参数是 headless 固定
  使用的默认 persona id，见 §6.2.1）。WAL 需要恢复时只读可能打不开——此时 `console.warn` 附错误原文并按
  "无积压"返回；判定完立即 `db.close()`（只关这一条），再走 `openMemoryCore()`。
- **电量门 fail-closed**：headless 直调 `NativeModules.MnemoDevice.getPowerState()`，抛错 / 缺
  模块 / 返回值不合法（`charging` 非布尔或 `batteryLevel` 越界）一律当低电量。**刻意不用**
  `getAndroidPowerState()`——它异常时返回"在充电、100%"。这与 App 里"读不到就当满电"的取舍
  相反，是有意的：App 里用户在场、错误可感知可重试；headless 无人值守，放行等于没有电量门。
- **惰性 require**：`index.js` 会 import `headlessDreamTask` 做注册，所以 op-sqlite /
  llamaEngine / embedder / modelDownloadBridge 全在函数内部 require，且第一行就判开关；false 时
  连 require 都不发生，App 冷启动不背这条依赖链。
- **未验证项：`startService` 在 Android 8+ 可能被后台限制静默拦掉。** `DreamWorker` 捕获异常、
  打 `startService blocked by background limits`、返回 success（不 retry，避免重试风暴）——
  也就是说可能"安静地永远不工作"。这是真机验证第一项。备选方案（本支不实现）：改
  `CoroutineWorker` + `setForeground`（进入前台服务允许名单）再 `startService`，或把 headless
  逻辑搬进 `JobService`。

### 6.2 仍未在设备侧验证（清单）

- [ ] `startService` 在 Android 8+ 后台限制下是否真的能起来（第一优先级，可能静默失败）。
- [ ] release 构建下 headless 起 JS 的端到端行为（§2.4 debug 陷阱）。
- [ ] force-stop 后 tick → headless 任务执行 → 结束后进程回收。
- [ ] headless 与 App 冷启动窄窗口：`waitForHeadlessRuntimeIdle(30_000)` 超时后两个引擎短暂
      并存的表现。
- [ ] Kotlin / manifest 真编译（由合并后 android.yml run 结论确认）。

### 6.2.1 已知限制：headless 只覆盖默认 persona

进程被杀后的 headless 抽取（情形 B）**固定使用默认 persona**，不读取当前 active persona：

- headless 跑在一个全新进程里，没有 UI、没有 AppContext，也就没有"当前 persona"这个概念。
  `src/platform/headlessDreamTask.ts` 的积压探测（`messages WHERE persona_id = ?`）和
  `dreamer.run(...)` 都以该默认 id 为参数，`src/core/extraction/headlessDream.ts` 不感知 persona。
- 因此非默认 persona 的对话积压不会在 headless 周期里被消化。

**这是有意的，不是遗漏。** 给 headless 引入"读 active persona"意味着它要打开 DB 读
`app_settings`、还要处理"记录的 persona 已不存在"的回退，收益却仅是让一个无人值守的周期
多覆盖几个 persona；而正确的接管点本来就在前台：用户切回 App 时，`ForegroundDrain` 按
**active persona**（`personaIdRef.current`）探测积压并在下一次回复/回前台时补跑。默认 persona
之外的积压不会丢失，只是推迟到下次前台返回。

## 7. 交付说明

早期骨架（空 worker、`DreamScheduler` 未被调用）已由本支接线：`DreamWorker` 在开关打开后
`startService(DreamHeadlessService)`；`DreamScheduler.schedule()` 加了首行早退并在
`MainApplication.onCreate` 接入调用点；`AndroidManifest.xml` 声明了 `WAKE_LOCK` 与
`DreamHeadlessService`。默认仍全部关闭（两个开关都是 false），不改变任何现有行为。

- Kotlin 无本地测试（本机无 Android SDK），编译正确性依赖 android.yml 真编译。
- JS 侧新增 2 个 suite（`headlessDream.test.ts`、`dreamRuntime.test.ts`），全套 49 suites /
  400 tests 全绿（基线 570d749 为 46 suites / 372 tests）。
- 禁止改动的文件（`dreamer.ts`、`resourceMutex.ts`、schema 等）均未改。
