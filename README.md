# MnemoPocket

端侧高记忆本地 LLM 陪伴引擎 — React Native (New Architecture) + TypeScript。

- 规格说明：[docs/llm_project_spec.md](docs/llm_project_spec.md)
- 评审与修改建议：[docs/spec-review.md](docs/spec-review.md)

## 目录结构

```
src/
  core/                    # 纯 TS，无 RN 依赖，可在 Node 中单测
    db/                    # SqlDriver 抽象 + schema/迁移
    memory/                # FactStore(冲突覆写) / EpisodicStore(混合检索) / scoring(半衰期公式)
    prompt/                # Token 预算与 ChatML 组装
    extraction/            # 后台提取 JSON schema、校验与写入
    device/                # 硬件分档
    runtime/               # 前后台模型互斥锁
    inference/             # InferenceEngine 端口
    orchestrator/          # 输入期预取
    __tests__/
  platform/                # 原生适配器：op-sqlite、llama.rn
  ui/screens/              # 对话 / 记忆检查器 / 模型中心
```

## 开发

```bash
npm install
npm run test:core     # 记忆内核单元测试 (Node + better-sqlite3)
npm run typecheck
npm run android       # 或 npm run ios（需先 cd ios && pod install）
```

## 里程碑

- [x] M1 工程骨架与记忆内核（schema、冲突覆写、半衰期检索、单测）
- [ ] M2 llama.rn 推理、分档、KV 快照、预取接线
- [ ] M3 后台提取管线、情绪状态机、WorkManager/BGTask
- [ ] M4 记忆检查器 UI、低内存降级
