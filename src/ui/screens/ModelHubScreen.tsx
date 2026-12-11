import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { TIERS, type DeviceTier } from '../../core/device/tiers';
import { EMBEDDING_MODEL, hfDownloadUrl, runBenchmark, type BenchmarkResult } from '../../platform/modelManager';
import { useApp } from '../context/AppContext';

const GB = 1024 ** 3;
const MB = 1024 ** 2;

export function ModelHubScreen() {
  const { device, tier, recommendedTier, setTierOverride, engine, usingMockEngine } = useApp();
  const [bench, setBench] = useState<BenchmarkResult | null>(null);
  const [benching, setBenching] = useState(false);

  const onBenchmark = async () => {
    setBenching(true);
    try {
      setBench(await runBenchmark(engine));
    } finally {
      setBenching(false);
    }
  };

  return (
    <ScrollView contentContainerStyle={styles.root}>
      <View style={styles.card}>
        <Text style={styles.title}>本机硬件画像 (Android)</Text>
        <Text style={styles.meta}>
          物理内存：{device ? `${(device.totalRamBytes / GB).toFixed(1)} GB` : '检测中…'} · 当前 RSS：
          {device ? `${(device.rssBytes / MB).toFixed(0)} MB` : '—'}
        </Text>
        <Text style={styles.meta}>
          GPU 加速 (Vulkan)：{device?.gpuAccel ? '支持' : '未启用'} · 推荐档位：Tier-{recommendedTier}
        </Text>
        <Text style={styles.meta}>
          推理后端：{usingMockEngine ? 'Mock 演示模式（待下载 GGUF）' : 'llama.rn 本地推理'}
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
        <Text style={styles.title}>模型权重清单 (Hugging Face)</Text>
        <Text style={styles.item}>• 前台：{tier.foreground.file} (~{(tier.foreground.approxBytes / GB).toFixed(1)} GB)</Text>
        <Text style={styles.url} numberOfLines={1}>{hfDownloadUrl(tier.foreground)}</Text>
        <Text style={styles.item}>• 向量：{EMBEDDING_MODEL.file} (~{(EMBEDDING_MODEL.approxBytes / MB).toFixed(0)} MB)</Text>
      </View>

      <View style={styles.card}>
        <Text style={styles.title}>端侧性能测速</Text>
        <TouchableOpacity onPress={onBenchmark} disabled={benching} style={styles.btn}>
          <Text style={styles.btnText}>{benching ? '测速中…' : '一键测速'}</Text>
        </TouchableOpacity>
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
  item: { color: '#ddd', fontSize: 13, marginTop: 4 },
  url: { color: '#6b7280', fontSize: 11 },
  tierRow: { padding: 10, borderRadius: 8, backgroundColor: '#14171d', gap: 2 },
  tierActive: { borderWidth: 1, borderColor: '#c4b5fd' },
  tierTitle: { color: '#e8c3ff', fontSize: 14, fontWeight: '600' },
  btn: { backgroundColor: '#3a2f55', paddingVertical: 10, borderRadius: 8, alignItems: 'center', marginTop: 4 },
  btnText: { color: '#eee', fontSize: 14, fontWeight: '600' },
});
