import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

/** M4: valid facts, supersede timeline (FactStore.history), mood/relationship dashboard. */
export function MemoryInspectorScreen() {
  return (
    <View style={styles.c}>
      <Text style={styles.t}>记忆图谱检查器</Text>
      <Text style={styles.s}>有效画像 · 历史演变 · 情绪仪表盘（Milestone 4）</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  c: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  t: { color: '#eee', fontSize: 18 },
  s: { color: '#888', marginTop: 8 },
});
