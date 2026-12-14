import React, { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { modelRepo, N_CTX_PRESETS, TIERS, type DeviceTier, type DownloadableModel } from '../../core/device/tiers';
import { RSS_SOURCE_LABELS, type RssSource } from '../../platform/androidDevice';
import {
  DEFAULT_DOWNLOAD_MIRROR,
  DOWNLOAD_MIRRORS,
  EMBEDDING_MODEL,
  hfDownloadUrl,
  runBenchmark,
  type BenchmarkResult,
  type DownloadMirrorId,
} from '../../platform/modelManager';
import {
  allDownloadableModels,
  progressRatio,
  requiredModelsForTier,
  type DownloadState,
} from '../../platform/modelDownload';
import {
  DEFAULT_REMOTE_API_CONFIG,
  isRemoteApiReady,
  OpenAICompatibleEngine,
  REMOTE_API_PRESETS,
  type RemoteApiConfig,
} from '../../platform/remoteApiEngine';
import { useApp } from '../context/AppContext';

const GB = 1024 ** 3;
const MB = 1024 ** 2;

function formatRss(bytes: number, source?: RssSource): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '未知';
  const value = `${(bytes / MB).toFixed(0)} MB`;
  return source && source !== 'none' ? `${value} · ${RSS_SOURCE_LABELS[source]}` : value;
}

function statusLabel(model: DownloadableModel, state: DownloadState | undefined, installed: boolean) {
  if (state?.status === 'downloading') {
    const pct = (progressRatio(state.receivedBytes, state.totalBytes) * 100).toFixed(0);
    return `下载中 ${pct}% (${(state.receivedBytes / MB).toFixed(0)}/${(state.totalBytes / MB).toFixed(0)} MB)`;
  }
  if (state?.status === 'error') return `失败：${state.error ?? '未知错误'}`;
  if (state?.status === 'cancelled') return '已取消（可重试，断点保留）';
  if (installed || state?.status === 'done') return '已下载';
  return '未下载';
}

export function ModelHubScreen() {
  const {
    device,
    tier,
    recommendedTier,
    setTierOverride,
    engine,
    usingMockEngine,
    downloads,
    downloadStates,
    downloadMirror = DEFAULT_DOWNLOAD_MIRROR,
    setDownloadMirror,
    customOverrides = {},
    setCustomModelOverride,
    nCtxOverride = null,
    setNCtxOverride,
    effectiveNCtx = tier.nCtx,
    autoCompressContext = true,
    setAutoCompressContext,
    remoteApiConfig = DEFAULT_REMOTE_API_CONFIG,
    saveRemoteApiConfig,
    mutex,
  } = useApp();
  const [bench, setBench] = useState<BenchmarkResult | null>(null);
  const [benchNotice, setBenchNotice] = useState<string | null>(null);
  const [benching, setBenching] = useState(false);
  const [bundleBusy, setBundleBusy] = useState(false);
  const [bundleNotice, setBundleNotice] = useState<string | null>(null);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [apiDraft, setApiDraft] = useState<RemoteApiConfig>(remoteApiConfig);
  const [apiNotice, setApiNotice] = useState<string | null>(null);
  const [apiTesting, setApiTesting] = useState(false);
  const [, forceRender] = useState(0);

  useEffect(() => {
    setApiDraft(remoteApiConfig);
  }, [remoteApiConfig]);

  useEffect(() => {
    if (!downloads) return;
    return downloads.subscribe(() => forceRender(v => v + 1));
  }, [downloads]);

  const recommended = TIERS[recommendedTier];
  const recommendedIds = new Set([
    recommended.foreground.id,
    recommended.background.id,
    EMBEDDING_MODEL.id,
  ]);
  const candidates = allDownloadableModels().sort((a, b) => {
    const ar = recommendedIds.has(a.id) ? 0 : 1;
    const br = recommendedIds.has(b.id) ? 0 : 1;
    return ar - br;
  });

  const requiredForRecommended = requiredModelsForTier(recommendedTier);
  const missingRecommended = requiredForRecommended.filter(
    m => !(downloads?.isInstalled(m.file) ?? false),
  );

  const onDownloadBundle = async () => {
    if (!downloads || bundleBusy) return;
    setBundleBusy(true);
    setBundleNotice(null);
    try {
      const res = await downloads.downloadTierBundle(recommendedTier);
      if (res.failed.length > 0) {
        setBundleNotice(`部分模型未完成（${res.failed.length} 个），可重试续传`);
      } else if (res.started.length === 0) {
        setBundleNotice('推荐档位所需模型已全部就绪');
      } else {
        setBundleNotice(`已开始/完成 ${res.started.length} 个推荐模型下载`);
      }
    } catch (err) {
      setBundleNotice(`一键下载失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBundleBusy(false);
    }
  };

  const onImportGguf = async () => {
    if (!downloads) return;
    setImportNotice(null);
    try {
      const imported = await downloads.importLocalGguf();
      if (imported) {
        setImportNotice(`已导入 ${imported.fileName}，可在下方设为前台/后台/向量模型`);
      }
    } catch (err) {
      setImportNotice(`导入失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const onSaveApi = async (next: RemoteApiConfig = apiDraft) => {
    setApiNotice(null);
    await saveRemoteApiConfig?.(next);
    setApiNotice(
      isRemoteApiReady(next)
        ? `已启用外部 API（${next.model}）`
        : '已关闭外部 API，恢复纯本地离线模式',
    );
  };

  const onTestApi = async () => {
    if (apiTesting) return;
    setApiTesting(true);
    setApiNotice(null);
    const t0 = Date.now();
    try {
      const probe = new OpenAICompatibleEngine({ ...apiDraft, enabled: true });
      const res = await probe.complete({
        prompt: '<|im_start|>user\n回复 OK<|im_end|>\n<|im_start|>assistant\n',
        maxTokens: 16,
        temperature: 0,
      });
      setApiNotice(`连接成功（${Date.now() - t0} ms）：${res.text.trim().slice(0, 40)}`);
    } catch (err) {
      setApiNotice(`连接失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setApiTesting(false);
    }
  };

  const onBenchmark = async () => {
    setBenching(true);
    setBenchNotice(null);
    // Benchmarks share the engine with chat and background extraction. If a
    // dream holds it, do not preempt: fail fast and ask the user to retry.
    if (!mutex.acquireForeground()) {
      setBenchNotice('正在使用模型，稍后再试');
      setBenching(false);
      return;
    }
    try {
      setBench(await runBenchmark(engine));
    } catch (err) {
      setBenchNotice(`测速失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      mutex.releaseForeground();
      setBenching(false);
    }
  };

  return (
    <ScrollView contentContainerStyle={styles.root}>
      <View style={styles.card}>
        <Text style={styles.title}>本机硬件画像 (Android)</Text>
        <Text style={styles.meta}>
          物理内存：{device ? `${(device.totalRamBytes / GB).toFixed(1)} GB` : '检测中…'} · 当前 RSS：
          {device ? formatRss(device.rssBytes, device.rssSource) : '—'}
        </Text>
        <Text style={styles.meta}>
          GPU 加速 (Vulkan)：{device?.gpuAccel ? '支持' : '未启用'} · 推荐档位：Tier-{recommendedTier}
        </Text>
        <Text style={styles.meta}>
          推理后端：{isRemoteApiReady(remoteApiConfig)
            ? `外部 API（${remoteApiConfig.model}）`
            : usingMockEngine
              ? 'Mock 演示模式（下载后自动切换真实模型）'
              : 'llama.rn 本地推理'}
        </Text>
      </View>

      <View style={styles.card}>
        <Text style={styles.title}>档位选择</Text>
        {([1, 2, 3] as DeviceTier[]).map(k => {
          const t = TIERS[k];
          const active = tier.tier === k;
          return (
            <TouchableOpacity key={k} onPress={() => setTierOverride(k)} style={[styles.tierRow, active && styles.tierActive]}>
              <Text style={styles.tierTitle}>
                Tier-{k} {k === recommendedTier ? '(推荐)' : ''}
              </Text>
              <Text style={styles.meta}>
                前台：{t.foreground.id} · 后台：{t.background.id} · n_ctx {t.nCtx}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>

      <View style={styles.card}>
        <Text style={styles.title}>上下文窗口 (n_ctx) 与自动压缩</Text>
        <Text style={styles.meta}>
          当前生效：{effectiveNCtx} tokens{nCtxOverride ? '（手动档位）' : `（Tier-${tier.tier} 默认）`} · 越高越占内存
        </Text>
        <View style={styles.row}>
          <TouchableOpacity
            testID="nctx-auto"
            onPress={() => setNCtxOverride?.(null)}
            style={[styles.slotChip, nCtxOverride === null && styles.tierActive]}
          >
            <Text style={styles.chipText}>自动 ({tier.nCtx})</Text>
          </TouchableOpacity>
          {N_CTX_PRESETS.map(v => (
            <TouchableOpacity
              key={v}
              testID={`nctx-${v}`}
              onPress={() => setNCtxOverride?.(v)}
              style={[styles.slotChip, nCtxOverride === v && styles.tierActive]}
            >
              <Text style={styles.chipText}>{v}</Text>
            </TouchableOpacity>
          ))}
        </View>
        <TouchableOpacity
          testID="toggle-auto-compress"
          onPress={() => setAutoCompressContext?.(!autoCompressContext)}
          style={[styles.tierRow, autoCompressContext && styles.tierActive]}
        >
          <Text style={styles.tierTitle}>
            自动压缩上下文：{autoCompressContext ? '已开启 ✓' : '已关闭'}
          </Text>
          <Text style={styles.meta}>
            超出窗口的旧对话自动浓缩为滚动摘要，保持长对话连续不断档，无需新开会话。
          </Text>
        </TouchableOpacity>
      </View>

      <View style={styles.card}>
        <View style={styles.cardHeaderRow}>
          <Text style={styles.title}>外部 API 接入（OpenAI 兼容）</Text>
          <TouchableOpacity
            testID="toggle-remote-api"
            onPress={() => {
              const next = { ...apiDraft, enabled: !apiDraft.enabled };
              setApiDraft(next);
              onSaveApi(next);
            }}
            style={[styles.slotChip, apiDraft.enabled && styles.tierActive]}
          >
            <Text style={styles.chipText}>{apiDraft.enabled ? '已启用 ✓' : '未启用（纯离线）'}</Text>
          </TouchableOpacity>
        </View>
        <Text style={styles.meta}>
          支持 DeepSeek / 硅基流动 / OpenAI / 本地 Ollama 等兼容端点。仅在主动启用时发起外部请求，密钥仅存本机。
        </Text>
        <View style={styles.row}>
          {REMOTE_API_PRESETS.map(p => (
            <TouchableOpacity
              key={p.label}
              onPress={() => setApiDraft(prev => ({ ...prev, baseUrl: p.baseUrl, model: p.model }))}
              style={styles.slotChip}
            >
              <Text style={styles.chipText}>{p.label}</Text>
            </TouchableOpacity>
          ))}
        </View>
        <TextInput
          testID="remote-api-url"
          style={styles.apiInput}
          value={apiDraft.baseUrl}
          placeholder="Base URL（如 https://api.deepseek.com/v1）"
          placeholderTextColor="#666"
          autoCapitalize="none"
          onChangeText={v => setApiDraft(prev => ({ ...prev, baseUrl: v }))}
        />
        <TextInput
          testID="remote-api-key"
          style={styles.apiInput}
          value={apiDraft.apiKey}
          placeholder="API Key（本地 Ollama 可留空）"
          placeholderTextColor="#666"
          secureTextEntry
          autoCapitalize="none"
          onChangeText={v => setApiDraft(prev => ({ ...prev, apiKey: v }))}
        />
        <TextInput
          testID="remote-api-model"
          style={styles.apiInput}
          value={apiDraft.model}
          placeholder="模型名称（如 deepseek-chat）"
          placeholderTextColor="#666"
          autoCapitalize="none"
          onChangeText={v => setApiDraft(prev => ({ ...prev, model: v }))}
        />
        <View style={styles.row}>
          <TouchableOpacity testID="remote-api-save" onPress={() => onSaveApi(apiDraft)} style={styles.btn}>
            <Text style={styles.btnText}>保存并应用</Text>
          </TouchableOpacity>
          <TouchableOpacity
            testID="remote-api-test"
            disabled={apiTesting}
            onPress={onTestApi}
            style={styles.btnSecondary}
          >
            <Text style={styles.btnText}>{apiTesting ? '测试中…' : '测试连通性'}</Text>
          </TouchableOpacity>
        </View>
        {apiNotice && <Text style={styles.meta}>{apiNotice}</Text>}
      </View>

      <View style={styles.card}>
        <Text style={styles.title}>下载镜像渠道</Text>
        <View style={styles.row}>
          {(Object.keys(DOWNLOAD_MIRRORS) as DownloadMirrorId[]).map(id => {
            const m = DOWNLOAD_MIRRORS[id];
            const active = downloadMirror === id;
            return (
              <TouchableOpacity
                key={id}
                testID={`mirror-${id}`}
                onPress={() => setDownloadMirror?.(id)}
                style={[styles.chip, active && styles.tierActive]}
              >
                <Text style={styles.chipText}>{m.label}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
        <TouchableOpacity
          testID="download-recommended-bundle"
          disabled={!downloads || bundleBusy || missingRecommended.length === 0}
          onPress={onDownloadBundle}
          style={styles.btn}
        >
          <Text style={styles.btnText}>
            {bundleBusy
              ? '正在批量获取推荐模型…'
              : missingRecommended.length === 0
                ? `Tier-${recommendedTier} 推荐模型已全部就绪`
                : `一键获取 Tier-${recommendedTier} 全部推荐模型（缺 ${missingRecommended.length} 个）`}
          </Text>
        </TouchableOpacity>
        {bundleNotice && <Text style={styles.meta}>{bundleNotice}</Text>}
      </View>

      <View style={styles.card}>
        <Text style={styles.title}>按需下载 GGUF（手动触发）</Text>
        <Text style={styles.meta}>文件保存到应用私有 files/models；支持断点续传与取消。仅 Tier 3 推荐 4B，可自行选择。</Text>
        {candidates.map(model => {
          const state = downloadStates[model.id];
          const installed = downloads?.isInstalled(model.file) ?? false;
          const busy = state?.status === 'downloading';
          const recommendedForTier = model.tiers.includes(recommendedTier);
          return (
            <View key={model.id} style={styles.modelRow}>
              <Text style={styles.item}>
                {model.label} {recommendedForTier ? '· 当前档位推荐' : '· 可选'} (~{(model.approxBytes / GB).toFixed(1)} GB)
              </Text>
              <Text style={styles.url} numberOfLines={1}>{hfDownloadUrl(model, modelRepo(model), downloadMirror)}</Text>
              <Text style={styles.meta}>{statusLabel(model, state, installed)}</Text>
              <View style={styles.row}>
                <TouchableOpacity
                  disabled={!downloads || busy}
                  onPress={() => { downloads?.start(model); }}
                  style={styles.btn}
                >
                  <Text style={styles.btnText}>{busy ? '下载中…' : installed ? '重新下载' : '下载'}</Text>
                </TouchableOpacity>
                {busy && (
                  <TouchableOpacity onPress={() => { downloads?.cancel(model.id); }} style={styles.btnSecondary}>
                    <Text style={styles.btnText}>取消</Text>
                  </TouchableOpacity>
                )}
                {installed && !busy && (
                  <TouchableOpacity onPress={() => { downloads?.delete(model); }} style={styles.btnSecondary}>
                    <Text style={styles.btnText}>删除</Text>
                  </TouchableOpacity>
                )}
              </View>
            </View>
          );
        })}
      </View>

      <View style={styles.card}>
        <View style={styles.cardHeaderRow}>
          <Text style={styles.title}>已下载与导入模型</Text>
          <TouchableOpacity testID="import-local-gguf" disabled={!downloads} onPress={onImportGguf} style={styles.btnSecondary}>
            <Text style={styles.btnText}>导入本地 GGUF</Text>
          </TouchableOpacity>
        </View>
        {importNotice && <Text style={styles.meta}>{importNotice}</Text>}
        {(downloads?.installed ?? []).length === 0 ? (
          <Text style={styles.meta}>暂无。下载或导入本地 .gguf 后即可在对话与后台记忆提炼中使用。</Text>
        ) : (
          (downloads?.installed ?? []).map(m => {
            const isFg = customOverrides.foreground === m.fileName;
            const isBg = customOverrides.background === m.fileName;
            const isEmb = customOverrides.embedding === m.fileName;
            return (
              <View key={m.fileName} style={styles.modelRow}>
                <Text style={styles.item}>
                  • {m.fileName} ({(m.size / MB).toFixed(0)} MB)
                </Text>
                <View style={styles.row}>
                  <TouchableOpacity
                    onPress={() => setCustomModelOverride?.('foreground', isFg ? null : m.fileName)}
                    style={[styles.slotChip, isFg && styles.tierActive]}
                  >
                    <Text style={styles.chipText}>{isFg ? '前台 ✓' : '设为前台'}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    onPress={() => setCustomModelOverride?.('background', isBg ? null : m.fileName)}
                    style={[styles.slotChip, isBg && styles.tierActive]}
                  >
                    <Text style={styles.chipText}>{isBg ? '后台 ✓' : '设为后台'}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    onPress={() => setCustomModelOverride?.('embedding', isEmb ? null : m.fileName)}
                    style={[styles.slotChip, isEmb && styles.tierActive]}
                  >
                    <Text style={styles.chipText}>{isEmb ? '向量 ✓' : '设为向量'}</Text>
                  </TouchableOpacity>
                </View>
              </View>
            );
          })
        )}
      </View>

      <View style={styles.card}>
        <Text style={styles.title}>端侧性能测速</Text>
        <TouchableOpacity onPress={onBenchmark} disabled={benching} style={styles.btn}>
          <Text style={styles.btnText}>{benching ? '测速中…' : '一键测速'}</Text>
        </TouchableOpacity>
        {benchNotice && <Text style={styles.warn}>{benchNotice}</Text>}
        {bench && (
          <Text style={styles.meta}>
            Prefill: {bench.prefillTps} tok/s · Decode: {bench.decodeTps} tok/s · 耗时 {bench.elapsedMs} ms
          </Text>
        )}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: { padding: 12, gap: 12 },
  card: { backgroundColor: '#1c1f26', borderRadius: 12, padding: 14, gap: 6 },
  title: { color: '#eee', fontSize: 15, fontWeight: '600', marginBottom: 4 },
  meta: { color: '#9aa0ac', fontSize: 13 },
  warn: { color: '#f87171', fontSize: 13 },
  item: { color: '#ddd', fontSize: 13, marginTop: 4 },
  url: { color: '#6b7280', fontSize: 11 },
  tierRow: { padding: 10, borderRadius: 8, backgroundColor: '#14171d', gap: 2 },
  tierActive: { borderWidth: 1, borderColor: '#c4b5fd' },
  tierTitle: { color: '#e8c3ff', fontSize: 14, fontWeight: '600' },
  modelRow: { paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: '#2a2e37', gap: 2 },
  row: { flexDirection: 'row', gap: 8, marginTop: 4, flexWrap: 'wrap' },
  cardHeaderRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  chip: { flex: 1, paddingVertical: 8, paddingHorizontal: 10, borderRadius: 8, backgroundColor: '#14171d', alignItems: 'center' },
  slotChip: { paddingVertical: 6, paddingHorizontal: 10, borderRadius: 8, backgroundColor: '#14171d' },
  chipText: { color: '#ddd', fontSize: 12, fontWeight: '600' },
  apiInput: { color: '#eee', backgroundColor: '#111318', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8, fontSize: 13 },
  btn: { backgroundColor: '#3a2f55', paddingVertical: 10, paddingHorizontal: 16, borderRadius: 8, alignItems: 'center' },
  btnSecondary: { backgroundColor: '#333842', paddingVertical: 10, paddingHorizontal: 16, borderRadius: 8, alignItems: 'center' },
  btnText: { color: '#eee', fontSize: 14, fontWeight: '600' },
});
