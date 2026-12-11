import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { TIERS } from '../../core/device/tiers';

/** M2: device profiling (native RAM/GPU probe), resumable GGUF download, benchmark. */
export function ModelHubScreen() {
  return (
    <View style={styles.c}>
      <Text style={styles.t}>模型与性能中心</Text>
      {Object.values(TIERS).map(t => (
        <Text key={t.tier} style={styles.s}>
          Tier-{t.tier}: {t.foreground.id} / bg {t.background.id} · n_ctx {t.nCtx}
        </Text>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  c: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 16 },
  t: { color: '#eee', fontSize: 18, marginBottom: 12 },
  s: { color: '#aaa', marginTop: 4, fontSize: 13 },
});
