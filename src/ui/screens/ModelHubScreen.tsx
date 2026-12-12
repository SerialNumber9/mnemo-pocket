import React, { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { modelRepo, TIERS, type DeviceTier, type DownloadableModel } from '../../core/device/tiers';
import { RSS_SOURCE_LABELS, type RssSource } from '../../platform/androidDevice';
import { EMBEDDING_MODEL, hfDownloadUrl, runBenchmark, type BenchmarkResult } from '../../platform/modelManager';
import {
  allDownloadableModels,
  progressRatio,
  type DownloadState,
} from '../../platform/modelDownload';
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
  const { device, tier, recommendedTier, setTierOverride, engine, usingMockEngine, downloads, downloadStates, mutex } = useApp();
  const [bench, setBench] = useState<BenchmarkResult | null>(null);
  const [benchNotice, setBenchNotice] = useState<string | null>(null);
  const [benching, setBenching] = useState(false);
  const [, forceRender] = useState(0);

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
          推理后端：{usingMockEngine ? 'Mock 演示模式（下载后自动切换真实模型）' : 'llama.rn 本地推理'}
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
              <Text style={styles.url} numberOfLines={1}>{hfDownloadUrl(model, modelRepo(model))}</Text>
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
        <Text style={styles.title}>已下载模型</Text>
        {(downloads?.installed ?? []).length === 0 ? (
          <Text style={styles.meta}>暂无。下载后会自动在对话与后台记忆提炼中使用。</Text>
        ) : (
          (downloads?.installed ?? []).map(m => (
            <Text key={m.fileName} style={styles.item}>
              • {m.fileName} ({(m.size / MB).toFixed(0)} MB)
            </Text>
          ))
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
  row: { flexDirection: 'row', gap: 8, marginTop: 4 },
  btn: { backgroundColor: '#3a2f55', paddingVertical: 10, paddingHorizontal: 16, borderRadius: 8, alignItems: 'center' },
  btnSecondary: { backgroundColor: '#333842', paddingVertical: 10, paddingHorizontal: 16, borderRadius: 8, alignItems: 'center' },
  btnText: { color: '#eee', fontSize: 14, fontWeight: '600' },
});
