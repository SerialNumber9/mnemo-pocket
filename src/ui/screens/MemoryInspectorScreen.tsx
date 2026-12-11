import React, { useState } from 'react';
import {
  Alert,
  Modal,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import type { FactNode } from '../../core/memory/factStore';
import { DEFAULT_PERSONA_ID, moodLabelFromValence } from '../../core/memory/personaStore';
import { useApp } from '../context/AppContext';

type SubTab = 'profile' | 'timeline' | 'mood';

export function MemoryInspectorScreen() {
  const { persona, validFacts, facts, refreshState } = useApp();
  const [sub, setSub] = useState<SubTab>('profile');
  const [editing, setEditing] = useState<FactNode | null>(null);
  const [draft, setDraft] = useState('');
  const [timeline, setTimeline] = useState<{ title: string; nodes: FactNode[] } | null>(null);

  const openHistory = async (f: FactNode) => {
    if (!facts) return;
    const nodes = await facts.history(DEFAULT_PERSONA_ID, f.entity, f.attribute);
    setTimeline({ title: `${f.entity}.${f.attribute}`, nodes });
    setSub('timeline');
  };

  const saveEdit = async () => {
    if (editing && facts && draft.trim()) {
      await facts.userEdit(DEFAULT_PERSONA_ID, editing.entity, editing.attribute, draft.trim());
      await refreshState();
    }
    setEditing(null);
  };

  const deleteFact = (f: FactNode) => {
    Alert.alert('删除记忆', `确认删除 ${f.entity}.${f.attribute}？`, [
      { text: '取消', style: 'cancel' },
      {
        text: '删除',
        style: 'destructive',
        onPress: async () => {
          await facts?.remove(f.id);
          await refreshState();
        },
      },
    ]);
  };

  return (
    <View style={styles.root}>
      <View style={styles.subTabs}>
        {([
          ['profile', '有效画像'],
          ['timeline', '演变时间线'],
          ['mood', '情绪仪表盘'],
        ] as [SubTab, string][]).map(([k, label]) => (
          <TouchableOpacity key={k} onPress={() => setSub(k)} style={[styles.subTab, sub === k && styles.subTabActive]}>
            <Text style={[styles.subText, sub === k && styles.subTextActive]}>{label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      <ScrollView contentContainerStyle={styles.body}>
        {sub === 'profile' && (
          validFacts.length === 0 ? (
            <Text style={styles.empty}>暂无结构化记忆，聊天后点击「整理记忆」即可生成。</Text>
          ) : (
            validFacts.map(f => (
              <TouchableOpacity
                key={f.id}
                style={styles.card}
                onPress={() => {
                  setEditing(f);
                  setDraft(f.value);
                }}
                onLongPress={() => deleteFact(f)}>
                <View style={styles.cardRow}>
                  <Text style={styles.key}>{f.entity}.{f.attribute}</Text>
                  <TouchableOpacity onPress={() => openHistory(f)}>
                    <Text style={styles.link}>演变 →</Text>
                  </TouchableOpacity>
                </View>
                <Text style={styles.val}>{f.value}</Text>
                <Text style={styles.meta}>
                  置信度 {(f.confidence * 100).toFixed(0)}% · 召回 {f.accessCount} 次{f.locked ? ' · 已锁定' : ''}
                  {f.causalContext ? ` · ${f.causalContext}` : ''}
                </Text>
              </TouchableOpacity>
            ))
          )
        )}

        {sub === 'timeline' && (
          timeline ? (
            <View>
              <Text style={styles.sectionTitle}>{timeline.title}</Text>
              {timeline.nodes.map(n => (
                <View key={n.id} style={styles.card}>
                  <Text style={styles.badge}>
                    {n.status === 'valid' ? '● 当前有效' : n.status === 'deprecated' ? '○ 已被覆写' : '△ 待确认'}
                  </Text>
                  <Text style={styles.val}>{n.value}</Text>
                  {n.causalContext && <Text style={styles.meta}>原因：{n.causalContext}</Text>}
                </View>
              ))}
            </View>
          ) : (
            <Text style={styles.empty}>在「有效画像」中点击任意条目的「演变 →」查看覆写历史。</Text>
          )
        )}

        {sub === 'mood' && (
          <View style={styles.card}>
            <Text style={styles.sectionTitle}>{persona?.name ?? 'Aki'} 内部状态机</Text>
            <Meter label="亲密度" value={persona?.intimacy ?? 10} max={100} />
            <Meter label="信任度" value={persona?.trust ?? 10} max={100} />
            <Meter label="精力值" value={persona?.energyLevel ?? 80} max={100} />
            <Text style={styles.meta}>
              当前情绪：{persona ? moodLabelFromValence(persona.moodValence) : '平静'}（效价{' '}
              {(persona?.moodValence ?? 0).toFixed(2)}）
            </Text>
            <Text style={styles.meta}>
              未完结心事：{persona?.unresolvedThought || '暂无'}
            </Text>
          </View>
        )}
      </ScrollView>

      <Modal visible={!!editing} transparent animationType="fade">
        <View style={styles.modalBg}>
          <View style={styles.modalCard}>
            <Text style={styles.sectionTitle}>编辑事实（保存后将锁定）</Text>
            <TextInput style={styles.input} value={draft} onChangeText={setDraft} />
            <View style={styles.modalRow}>
              <TouchableOpacity onPress={() => setEditing(null)}>
                <Text style={styles.meta}>取消</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={saveEdit}>
                <Text style={styles.link}>保存</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

function Meter({ label, value, max }: { label: string; value: number; max: number }) {
  const pct = Math.min(100, Math.max(0, (value / max) * 100));
  return (
    <View style={styles.meterWrap}>
      <View style={styles.cardRow}>
        <Text style={styles.key}>{label}</Text>
        <Text style={styles.meta}>{value}/{max}</Text>
      </View>
      <View style={styles.barBg}>
        <View style={[styles.barFill, { width: `${pct}%` }]} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  subTabs: { flexDirection: 'row', padding: 8, gap: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#262a34' },
  subTab: { flex: 1, alignItems: 'center', paddingVertical: 8, borderRadius: 8, backgroundColor: '#191c22' },
  subTabActive: { backgroundColor: '#2d2640' },
  subText: { color: '#888', fontSize: 13 },
  subTextActive: { color: '#e8c3ff', fontWeight: '600' },
  body: { padding: 12, gap: 10 },
  empty: { color: '#777', textAlign: 'center', marginTop: 40, fontSize: 14 },
  card: { backgroundColor: '#1c1f26', borderRadius: 12, padding: 12, gap: 6 },
  cardRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  key: { color: '#c4b5fd', fontSize: 13, fontWeight: '600' },
  val: { color: '#eee', fontSize: 15 },
  meta: { color: '#888', fontSize: 12 },
  link: { color: '#e8c3ff', fontSize: 13 },
  badge: { color: '#9fd8c0', fontSize: 12, fontWeight: '600' },
  sectionTitle: { color: '#eee', fontSize: 15, fontWeight: '600', marginBottom: 6 },
  meterWrap: { gap: 4, marginVertical: 4 },
  barBg: { height: 6, backgroundColor: '#2a2e38', borderRadius: 3, overflow: 'hidden' },
  barFill: { height: '100%', backgroundColor: '#a78bfa' },
  modalBg: { flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'center', padding: 20 },
  modalCard: { backgroundColor: '#1c1f26', borderRadius: 12, padding: 16, gap: 10 },
  input: { color: '#eee', backgroundColor: '#111318', borderRadius: 8, padding: 10 },
  modalRow: { flexDirection: 'row', justifyContent: 'flex-end', gap: 16 },
});
