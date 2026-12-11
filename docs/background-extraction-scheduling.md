# 后台提炼的进程级调度评估（RN 0.89 + 新架构）

> 结论：**有条件可行**。RN 0.89 的 `HeadlessJsTaskService` 在新架构（bridgeless）下会复用
> `ReactApplication.reactHost` 单例并调用 `reactHost.start()` 在无 UI 进程里起 JS —— 这与本项目
> `MainApplication` 的写法完全匹配，且 `loadReactNative(this)` 在 `Application.onCreate` 中执行，
> WorkManager 拉起进程时同样会先走它，SoLoader / feature-flag 顺序有保证。"条件"是：WorkManager
> 依赖与初始化、Worker→Service 的后台启动限制、debug 构建无 bundle 三件事都只能靠 CI / 真机验证，
> 本机无法证实。因此本分支只落地**默认不生效的空 worker 骨架**，接线动作全部列为下一步。

评估范围：对照本仓库锁定的 RN 0.89.0（`package.json`）、`newArchEnabled=true`
（`android/gradle.properties:35`）、AGP 9.2.1 / Gradle 9.4.1 / Kotlin 2.3.21
（`android/build.gradle`、`android/gradle/wrapper/gradle-wrapper.properties`、
`node_modules/react-native/gradle/libs.versions.toml`），所有 Android 侧论断均取自
`node_modules/react-native/ReactAndroid` 的本地源码。凡本地代码无法证实的平台行为一律标注
**[未验证假设]**。

## 1. 现状：提炼只在进程存活的后台窗口运行

- 提炼管线 `BackgroundDreamer`（`src/core/extraction/dreamer.ts:40`）：锁内取
  `listUnextracted(personaId, 30)`（`src/core/memory/messageStore.ts:45`）→ 一次 384-token
  JSON 提取 → 最多 3 次 80-token 触发预计算，全程受 `ResourceMutex` 前后台互斥约束
  （`src/core/runtime/resourceMutex.ts`）。
- 调度 `AutoDreamScheduler`（`src/core/extraction/autoDream.ts:22`）：**只**响应
  `AppState` 变化（`src/ui/context/AppContext.tsx:581-584`）。进入后台等 60s grace
  （`BACKGROUND_GRACE_MS`，`resourceMutex.ts:12`），电量/充电门控（`MIN_BATTERY = 0.3`），
  skipped 后指数退避（60s→300s），完成后最多再排 5 轮 drain。
- 它明确不使用任何后台任务 API：进程被杀（冻结后回收）时本轮提炼中断，剩余 backlog
  （`messages.extracted = 0` 的行）要等到**下一次进程存活的后台窗口**才被消费。这正是
  "进程级调度"想补的洞：设备长期闲置（用户几天不打开 App）时，backlog 无限积压。

## 2. WorkManager periodic（15 分钟）能否在进程被杀后启动 JS

### 2.1 启动链（逐环对照本地源码）

WorkManager 的 `SystemJobService` 跑在应用主进程里 **[未验证假设：本机没有 work-runtime
源码/AAR 可读；"job 在 app 进程内执行、拉起即先走 Application.onCreate"是 WorkManager 的设计
约定，无法从本地仓库证实]**。假设成立，则链路为：

1. **进程创建 → `MainApplication.onCreate`**（`android/app/src/main/java/com/mnemopocket/MainApplication.kt:23-26`）
   调用 `loadReactNative(this)`。该函数是构建期生成的
   `com.facebook.react.ReactNativeApplicationEntryPoint.loadReactNative`，内容为
   `SoLoader.init(context, OpenSourceMergedSoMapping.INSTANCE)` + 新架构时
   `DefaultNewArchitectureEntryPoint.load()` + edge-to-edge flag
   （`node_modules/@react-native/gradle-plugin/react-native-gradle-plugin/src/main/kotlin/com/facebook/react/tasks/GenerateEntryPointTask.kt:84-101`，
   `IS_NEW_ARCHITECTURE_ENABLED` 由 gradle-plugin 按 `newArchEnabled` 注入
   `AgpConfiguratorUtils.kt:61`）。**任何**进程启动（含 WorkManager 拉起）都先执行它，
   因此 headless 场景下 SoLoader 与 feature flags 的初始化顺序天然满足。
2. **Worker 触发 headless service**：`HeadlessJsTaskService.onStartCommand` 读取
   `getTaskConfig(intent)` 后调用 `startTask(config)`
   （`node_modules/react-native/ReactAndroid/src/main/java/com/facebook/react/HeadlessJsTaskService.kt:41-48`），
   `startTask` 先 `acquireWakeLockNow`（PARTIAL_WAKE_LOCK，`HeadlessJsTaskService.kt:67-70, 174-187`），
   再在 `reactContext == null` 时走 `createReactContextAndScheduleTask`。
3. **新架构分支直接复用 ReactHost 单例**：`createReactContextAndScheduleTask` 在
   `ReactNativeNewArchitectureFeatureFlags.enableBridgelessArchitecture()` 为 true 时
   `checkNotNull(reactHost)` → `reactHost.addReactInstanceEventListener(...)` →
   `reactHost.start()`（`HeadlessJsTaskService.kt:139-159`）。其中 `reactHost` 取自
   `(application as ReactApplication).reactHost`（`HeadlessJsTaskService.kt:124-129`）。
   本项目 `MainApplication` 正是 `Application(), ReactApplication`，`reactHost` 为
   `by lazy { getDefaultReactHost(...) }` 的单例（`MainApplication.kt:10-21`），headless
   service 拿到的就是前台用的同一个 host —— JS bundle、native modules、`MnemoDevice` /
   `MnemoDownload` 包全部复用，不需要第二个实例。
4. **`reactHost.start()` 在无 Activity 时可用**：`ReactHostImpl.start()` = 在后台线程执行
   `getOrCreateStartTask()`（`ReactAndroid/src/main/java/com/facebook/react/runtime/ReactHostImpl.kt:182`），
   其核心 `getOrCreateReactInstanceTask()` 创建 `BridgelessReactContext` 与 `ReactInstance`
   并 `instance.loadJSBundle(bundleLoader)`（`ReactHostImpl.kt:1009-1075`，loadJSBundle
   在 1058）。整个过程不要求 Activity 存在；`onHostResume` 只会由 Activity 侧调用
   （`ReactDelegate.onHostResume`，`ReactAndroid/src/main/java/com/facebook/react/ReactDelegate.kt:118-135`），
   headless 场景 lifecycle 停在 `BEFORE_CREATE`
   （`ReactLifecycleStateManager.kt:16-30` + `common/LifecycleState.kt`）。
5. **任务派发给 JS**：context 初始化完成后 ReactHost 触发
   `onReactContextInitialized` 监听器（`ReactHostImpl.kt:1121-1123`），headless service 在其中
   `invokeStartTask` → `HeadlessJsTaskContext.startTask(config)`，最终通过
   `AppRegistry.startHeadlessTask(taskId, taskKey, data)` 进入 JS
   （`jstasks/HeadlessJsTaskContext.kt:62-101`，`modules/appregistry/AppRegistry.kt:20`）。
   JS 侧由 `AppRegistry.registerHeadlessTask(taskKey, provider)` 注册的 provider 执行
   （`node_modules/react-native/Libraries/ReactNative/AppRegistryImpl.js:263-297`），
   Promise 完成后经 `HeadlessJsTaskSupport` turbo module `notifyTaskFinished` 回到 native
   （`AppRegistryImpl.js:299-338`；该 module 在新架构 core 包中注册：
   `runtime/CoreReactPackage.kt:42,62`）。
6. **前台互斥检查不会拦截**：`HeadlessJsTaskContext.startTask` 只在
   `lifecycleState == RESUMED && !isAllowedInForeground` 时抛错
   （`HeadlessJsTaskContext.kt:78`）；headless 下 lifecycle 是 `BEFORE_CREATE`，不拦截。

### 2.2 超时语义：本地源码与"常见说法"不符

社区常说的 "30s / 10min 超时" 在 RN 0.89 源码中**不存在**。唯一的超时机制是
`HeadlessJsTaskConfig.timeout`（默认 0 = 无超时，`jstasks/HeadlessJsTaskConfig.kt:18-34`），
由 `HeadlessJsTaskContext.scheduleTaskTimeout` 在 UI 线程上调度 `finishTask`
（`HeadlessJsTaskContext.kt:95-96, 169-172`）。也就是说：超时时长完全由我们自定义的
`HeadlessJsTaskService` 子类在构造 config 时决定。提炼一轮（模型换载 + 一次 384-token 生成
+ 最多 3 次 80-token）在低端 ART 上可达数十秒到分钟级，config 应给足（如 10 分钟），且
`timeout` 到点只是 `finishTask`（移除任务并停 service，`HeadlessJsTaskService.kt:100-105`
在 `activeTasks` 清空后 `stopSelf()`），并不等于"任务被强制安全中止"——JS 侧不再收到通知，
所以**必须在 JS 任务里自己做墙钟预算**，超时只作为兜底。

另外 `onStartCommand` 返回 `START_REDELIVER_INTENT`（`HeadlessJsTaskService.kt:41-48`）：
service 被系统杀死后 intent 会重投，配合 `HeadlessJsTaskContext` 的 retry 机制
（`notifyTaskRetry`，`modules/core/HeadlessJsTaskSupportModule.kt:26-41`）语义是"尽力重跑"，
对提炼幂等（消息未标记 extracted 就会重试）是友好的。

### 2.3 电池 / Doze

- **[未验证假设]** WorkManager periodic 在 Doze 深眠下被推迟、实际执行频率不可保证
  （15 分钟只是下限，`PeriodicWorkRequest` 的最小间隔约束同样是平台文档行为，本地无法读
  work-runtime 源码证实）。这是采用该路线的固有代价：触发时机不可控。
- Android 12+ 前台服务限制不适用于本路线：worker 与 headless service 均非 FGS。
- 电量门控不必新写：JS 侧现有 `MnemoDevice.getPowerState`
  （`android/app/src/main/java/com/mnemopocket/MnemoDeviceModule.kt:58-77`，静态
  `ACTION_BATTERY_CHANGED` sticky 广播读取）+ `ResourceMutex.canRunBackground`
  （`resourceMutex.ts:136-140`）在 headless JS 里同样可用——但注意 headless 进程里
  `ResourceMutex` 是全新实例，phase 为 `active`，**必须先把 phase 置为 background**
  （或为 headless 任务绕过 grace 语义）才能通过 `canRunBackground`，见 §6 安全边界。

### 2.4 debug 构建的 bundle 陷阱

debug 构建（`debuggableVariants` 默认含 `debug`）不打 JS bundle，`reactHost` 在
`useDevSupport && allowPackagerServerAccess` 时先探测 Metro（`ReactHostImpl.kt:1131-1160`）：
Metro 在跑则从服务器拉 bundle，否则回落到 asset loader（`defaults/DefaultReactHost.kt:84-87`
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
  （`AppContext.tsx:627-633`，`ChatScreen.tsx:189`），只差"检测到 backlog 时自动建议/执行"。
- **充电时放宽**：`canRunBackground` 已有 `charging` 短路（`resourceMutex.ts:139`），
  插电时 grace/退避策略可以更激进（如退避上限从 300s 降到 60s）。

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

**结论：有条件可行。** 技术链路在 RN 0.89 本地源码中逐环成立（§2.1），三个未决条件：

1. `androidx.work:work-runtime-ktx` 在 AGP 9.2.1 / Gradle 9.4.1 / compileSdk 37 组合下的
   解析与 manifest 合并（本机无 SDK，须看 android.yml 的 `:app:assembleDebug`）。
2. Worker→`startService(headless)` 在目标机型的后台启动限制表现（§2.5）。
3. release 构建下 headless 起 JS 的端到端行为（§2.4 的 debug 陷阱绕开）。

### 真机验证清单（通过后才接线）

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
  plugin 配置，`@react-native/gradle-plugin/.../DependencyUtils.kt:48,96-123`）。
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

### JS 侧接线示例（仅文档，不落地——避免与 rss-refresh 抢 AppContext）

```ts
// index.js 或独立模块，需在 bundle 加载早期执行：
import { AppRegistry } from 'react-native';

AppRegistry.registerHeadlessTask('MnemoDream', async (data) => {
  // 注意：headless 进程里没有 React 组件树，AppProvider 的 store 全部不存在。
  // 需要一条独立于 AppContext 的引导路径：openDB -> 建 stores -> 构造
  // BackgroundDreamer（不带 model-swap hooks，见 §6）-> mutex.setPhase('background')
  // -> dreamer.run(personaId, power) -> 结束返回。
});
```

## 6. 安全边界（同时写进代码注释）

- worker 与 headless 任务**绝不**读写记忆 DB、绝不加载 llama 模型：进程被拉起时模型文件
  与内存不可控；且提炼的换载逻辑（`onPrepareBackgroundModel` / Tier 2/3 swap）依赖
  AppContext 生命周期，headless 下不可用；强行加载还会破坏 `ResourceMutex` 的前后台
  互斥语义。若未来落地 headless 提炼，也应只跑 Tier 1 的纯 JS/DB 部分。
- 不做网络。
- 本骨架默认不改变任何现有行为：`DreamWorker.doWork()` 只打一行日志并返回 success，
  `DreamScheduler.schedule` 也**未被任何代码调用**（见下）。

## 7. 本次交付说明

- 新增 `android/app/src/main/java/com/mnemopocket/dream/DreamWorker.kt`（空 worker）与
  `DreamScheduler.kt`（未被调用的调度入口）。
- `android/app/build.gradle` 增加 `androidx.work:work-runtime-ktx:2.9.1`（依据见上）。
- **未在 `MainApplication.onCreate` 接线**，有意的选择：本机无法验证 WorkManager 的
  provider 初始化是否随 manifest 合并生效，`WorkManager.getInstance()` 若初始化失败会在
  `Application.onCreate` 抛异常，等于每次启动都崩——对一个只打日志的空 worker 而言这个风险
  完全不值。接线是一行事，等 §5 清单第一、三项在 CI/真机通过后执行：

  ```kotlin
  // MainApplication.onCreate() 里加：
  DreamScheduler.schedule(this)
  ```

- Kotlin 无本地测试（本机无 Android SDK），编译正确性依赖 android.yml 真编译；代码保持
  最小 API 面（`Worker` / `WorkerParameters` / `PeriodicWorkRequestBuilder` /
  `ExistingPeriodicWorkPolicy` / `WorkManager`），import 精确。
- JS 侧零改动：测试维持 38 suites / 273 tests。
