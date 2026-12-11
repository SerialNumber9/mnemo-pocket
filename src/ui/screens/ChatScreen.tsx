import React, { useMemo, useRef, useState } from 'react';
import { FlatList, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { Prefetcher } from '../../core/orchestrator/prefetcher';

interface Msg {
  id: string;
  role: 'user' | 'assistant';
  text: string;
}

/** M1 shell: echo reply. M2 wires Orchestrator (recall → assemble → llama.rn stream). */
export function ChatScreen() {
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [input, setInput] = useState('');
  const seq = useRef(0);
  const prefetcher = useMemo(() => new Prefetcher<string[]>(async () => []), []);

  const send = async () => {
    const text = input.trim();
    if (!text) return;
    setInput('');
    await prefetcher.resolve(text);
    const id = String(++seq.current);
    setMsgs(m => [
      ...m,
      { id: `u${id}`, role: 'user', text },
      { id: `a${id}`, role: 'assistant', text: '（推理引擎将在 Milestone 2 接入）' },
    ]);
  };

  return (
    <View style={styles.flex}>
      <View style={styles.header}>
        <View style={styles.moodDot} />
        <Text style={styles.headerText}>Aki · 平静</Text>
      </View>
      <FlatList
        style={styles.flex}
        data={msgs}
        keyExtractor={m => m.id}
        renderItem={({ item }) => (
          <View style={[styles.bubble, item.role === 'user' ? styles.user : styles.bot]}>
            <Text style={styles.text}>{item.text}</Text>
          </View>
        )}
      />
      <View style={styles.inputRow}>
        <TextInput
          style={styles.input}
          value={input}
          placeholder="说点什么…"
          placeholderTextColor="#666"
          onChangeText={t => {
            setInput(t);
            prefetcher.onInput(t);
          }}
          onSubmitEditing={send}
        />
        <TouchableOpacity onPress={send} style={styles.send}>
          <Text style={styles.text}>发送</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', padding: 12 },
  moodDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: '#9fd8c0', marginRight: 8 },
  headerText: { color: '#ddd', fontSize: 16 },
  bubble: { margin: 6, padding: 10, borderRadius: 12, maxWidth: '80%' },
  user: { alignSelf: 'flex-end', backgroundColor: '#3a2f55' },
  bot: { alignSelf: 'flex-start', backgroundColor: '#23262e' },
  text: { color: '#eee', fontSize: 15 },
  inputRow: { flexDirection: 'row', padding: 8 },
  input: { flex: 1, color: '#eee', backgroundColor: '#1c1f26', borderRadius: 20, paddingHorizontal: 14 },
  send: { justifyContent: 'center', paddingHorizontal: 14 },
});
