import React, { useState } from 'react';
import {
  Alert,
  FlatList,
  Modal,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import type { Message } from '../../core/memory/messageStore';
import { moodLabelFromValence } from '../../core/memory/personaStore';
import { useApp } from '../context/AppContext';

export function ChatScreen() {
  const { persona, messages, memoryHealthy, orchestrator, refreshState, runDreamNow } = useApp();
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<Message | null>(null);
  const [editDraft, setEditDraft] = useState('');

  const send = async () => {
    const text = input.trim();
    if (!text || busy) return;
    setInput('');
    if (!orchestrator) return;
    setBusy(true);
    setStreaming('');
    try {
      await orchestrator.send(text, { onToken: partial => setStreaming(partial) });
      await refreshState();
    } finally {
      setStreaming(null);
      setBusy(false);
    }
  };

  const onBubbleLongPress = (m: Message) => {
    if (!orchestrator) return;
    const actions: { text: string; onPress?: () => void; style?: 'cancel' | 'destructive' }[] = [
      {
        text: '标记为重要记忆 (365天)',
        onPress: async () => {
          await orchestrator.pinMessageAsMemory(m.content);
          Alert.alert('已锁定', '该内容已存入情景记忆，半衰期锁定为 365 天。');
        },
      },
    ];
    if (m.role === 'assistant') {
      actions.push(
        {
          text: '重新生成',
          onPress: async () => {
            setBusy(true);
            setStreaming('');
            try {
              await orchestrator.regenerate(m.id, { onToken: p => setStreaming(p) });
              await refreshState();
            } finally {
              setStreaming(null);
              setBusy(false);
            }
          },
        },
        {
          text: '修改回复',
          onPress: () => {
            setEditing(m);
            setEditDraft(m.content);
          },
        },
      );
    }
    actions.push({ text: '取消', style: 'cancel' });
    Alert.alert('消息操作', undefined, actions);
  };

  const saveEdit = async () => {
    if (editing && orchestrator) {
      await orchestrator.editReply(editing.id, editDraft);
      await refreshState();
    }
    setEditing(null);
  };

  const triggerDream = async () => {
    const r = await runDreamNow();
    if (!r) return;
    if (r.skippedReason === 'no_messages') {
      Alert.alert('记忆整理', '暂无未处理的新对话。');
    } else if (r.skippedReason === 'preempted') {
      Alert.alert('记忆整理', '对话优先，本次整理已让出模型，稍后会自动重试。');
    } else if (r.skippedReason === 'mutex_denied') {
      Alert.alert('记忆整理', '当前有其他任务占用模型，请稍后再试。');
    } else {
      Alert.alert('记忆整理完成', `处理 ${r.processedMessages} 条消息，提取 ${r.facts.length} 条事实。`);
    }
  };

  const moodLabel = persona ? moodLabelFromValence(persona.moodValence) : '平静';
  const displayData: Message[] =
    streaming !== null
      ? [...messages, { id: '__stream__', personaId: '', role: 'assistant', content: streaming || '…', extracted: false, createdAt: Date.now() }]
      : messages;

  return (
    <View style={styles.flex}>
      <View style={styles.header}>
        <View style={styles.headerLeft}>
          <View style={[styles.moodDot, { backgroundColor: (persona?.moodValence ?? 0) >= 0 ? '#9fd8c0' : '#f2b880' }]} />
          <Text style={styles.headerText}>
            {persona?.name ?? 'Aki'} · {moodLabel}
          </Text>
        </View>
        <View style={styles.headerRight}>
          <View style={[styles.memDot, { backgroundColor: memoryHealthy ? '#4ade80' : '#f87171' }]} />
          <TouchableOpacity onPress={triggerDream} style={styles.dreamBtn}>
            <Text style={styles.dreamText}>整理记忆</Text>
          </TouchableOpacity>
        </View>
      </View>

      <FlatList
        style={styles.flex}
        contentContainerStyle={styles.listPad}
        data={displayData}
        keyExtractor={m => m.id}
        renderItem={({ item }) => (
          <TouchableOpacity
            activeOpacity={0.85}
            onLongPress={() => item.id !== '__stream__' && onBubbleLongPress(item)}
            style={[styles.bubble, item.role === 'user' ? styles.user : styles.bot]}>
            <Text style={styles.text}>{item.content}</Text>
          </TouchableOpacity>
        )}
      />

      <View style={styles.inputRow}>
        <TextInput
          style={styles.input}
          value={input}
          editable={!busy}
          placeholder="说点什么…"
          placeholderTextColor="#666"
          onChangeText={t => {
            setInput(t);
            orchestrator?.onInputChange(t);
          }}
          onSubmitEditing={send}
        />
        <TouchableOpacity onPress={send} disabled={busy} style={styles.send}>
          <Text style={styles.text}>{busy ? '…' : '发送'}</Text>
        </TouchableOpacity>
      </View>

      <Modal visible={!!editing} transparent animationType="fade">
        <View style={styles.modalBg}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>修改回复</Text>
            <TextInput style={styles.modalInput} value={editDraft} onChangeText={setEditDraft} multiline />
            <View style={styles.modalActions}>
              <TouchableOpacity onPress={() => setEditing(null)} style={styles.modalBtn}>
                <Text style={styles.muted}>取消</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={saveEdit} style={styles.modalBtn}>
                <Text style={styles.accent}>保存</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  listPad: { paddingHorizontal: 8, paddingBottom: 12 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#262a34' },
  headerLeft: { flexDirection: 'row', alignItems: 'center' },
  headerRight: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  moodDot: { width: 10, height: 10, borderRadius: 5, marginRight: 8 },
  memDot: { width: 8, height: 8, borderRadius: 4 },
  headerText: { color: '#eee', fontSize: 16, fontWeight: '500' },
  dreamBtn: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 12, backgroundColor: '#23262e' },
  dreamText: { color: '#c4b5fd', fontSize: 12 },
  bubble: { marginVertical: 4, padding: 10, borderRadius: 12, maxWidth: '82%' },
  user: { alignSelf: 'flex-end', backgroundColor: '#3a2f55' },
  bot: { alignSelf: 'flex-start', backgroundColor: '#23262e' },
  text: { color: '#eee', fontSize: 15, lineHeight: 21 },
  inputRow: { flexDirection: 'row', padding: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: '#262a34' },
  input: { flex: 1, color: '#eee', backgroundColor: '#1c1f26', borderRadius: 20, paddingHorizontal: 14, paddingVertical: 8 },
  send: { justifyContent: 'center', paddingHorizontal: 14 },
  modalBg: { flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'center', padding: 20 },
  modalCard: { backgroundColor: '#1c1f26', borderRadius: 14, padding: 16 },
  modalTitle: { color: '#eee', fontSize: 16, fontWeight: '600', marginBottom: 10 },
  modalInput: { color: '#eee', backgroundColor: '#111318', borderRadius: 8, padding: 10, minHeight: 80, textAlignVertical: 'top' },
  modalActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 16, marginTop: 12 },
  modalBtn: { padding: 6 },
  muted: { color: '#888', fontSize: 14 },
  accent: { color: '#e8c3ff', fontSize: 14, fontWeight: '600' },
});
