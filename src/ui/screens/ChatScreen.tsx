import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { MessageStore, type Message } from '../../core/memory/messageStore';
import { moodLabelFromValence } from '../../core/memory/personaStore';
import { TriggerStore, TRIGGER_EXPIRE_MS, type ProactiveTrigger } from '../../core/memory/triggerStore';
import { SendStoppedError } from '../../core/orchestrator/chatOrchestrator';
import { useApp } from '../context/AppContext';

/** Turns the orchestrator's technical errors into something a user can read. */
function readableSendError(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  if (message.includes('Background extraction is active')) {
    return '后台记忆整理正在占用模型，请稍后重试。';
  }
  if (message.includes('not loaded')) {
    return '模型尚未加载，请先在「模型」页启用本地模型。';
  }
  if (message.includes('Already generating a reply')) {
    return '正在生成回复，请稍候。';
  }
  return message || '发送失败，请重试。';
}

function isStopError(e: unknown): boolean {
  return e instanceof SendStoppedError || (e instanceof Error && e.name === 'SendStoppedError');
}

const DAY_MS = 24 * 3600 * 1000;

/**
 * Age label for a trigger card. Fresh triggers (< 24h old) carry no label; an
 * older one reads "N 天前" so a stale-but-still-relevant card is honest about
 * how late it is. Distinct from `formatOccurredAt`, which renders a timestamp.
 */
export function relativeDayLabel(triggerAt: number, now: number): string {
  const age = now - triggerAt;
  if (age < DAY_MS) return '';
  return `${Math.floor(age / DAY_MS)} 天前`;
}

interface SendFailure {
  message: string;
  /** Text to resend; null when the failed action was not a fresh send. */
  retryText: string | null;
}

export function ChatScreen() {
  const { persona, activePersonaId, messages, memoryHealthy, orchestrator, refreshState, runDreamNow, facts, adoptSnippetToPersona } = useApp();
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<Message | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [failure, setFailure] = useState<SendFailure | null>(null);
  const [activeTrigger, setActiveTrigger] = useState<ProactiveTrigger | null>(null);
  // Mirrors `busy` for callbacks captured before the state update lands (the
  // long-press menu can open while sending, then fire regenerate later).
  const busyRef = useRef(false);
  const markBusy = (next: boolean) => {
    busyRef.current = next;
    setBusy(next);
  };

  // TriggerStore has no internal cache and reads/writes only the shared DB, so
  // constructing one over FactStore's read-only driver is safe. AppContext does
  // not expose its trigger store; this mirrors how the Memory Inspector reaches
  // episodic storage through `facts.database`.
  const triggerStore = useMemo(
    () => (facts ? new TriggerStore(facts.database) : null),
    [facts],
  );

  // Ids the user already resolved this session. `markStatus` can fail (DB busy,
  // app closing), so this keeps a refreshState from popping the same card again.
  const handledTriggerIds = useRef<Set<string>>(new Set());

  const refreshTriggers = useCallback(async () => {
    // Not ready yet (or no active persona resolved): nothing to look up. The
    // next refreshState after startup re-runs this via the messages effect.
    if (!triggerStore || !activePersonaId) {
      setActiveTrigger(null);
      return;
    }
    try {
      // Expire old ready triggers first, so a card from ten days ago cannot
      // outrank today's. A failed sweep must not cost the user the card: the
      // due read below still runs and shows whatever is current.
      await triggerStore
        .dismissExpired(activePersonaId, TRIGGER_EXPIRE_MS)
        .catch(() => undefined);
      const due = await triggerStore.listDueReady(activePersonaId);
      setActiveTrigger(due.find(t => !handledTriggerIds.current.has(t.id)) ?? null);
    } catch {
      // A transient read failure should not clear a card the user is reading.
    }
  }, [triggerStore, activePersonaId]);

  // Runs on mount and whenever messages change, i.e. after every refreshState
  // (send, regenerate, edit, dream) and on the next foreground state refresh.
  // One card at a time: listDueReady is ordered by trigger_at, so the earliest
  // unresolved trigger wins and the next appears once this one is resolved.
  useEffect(() => {
    refreshTriggers();
  }, [refreshTriggers, messages]);

  const resolveTrigger = async (trigger: ProactiveTrigger, status: 'sent' | 'dismissed') => {
    // Ignore a second tap or a stale card during a persona switch.
    if (status === 'sent' && (handledTriggerIds.current.has(trigger.id) || trigger.personaId !== activePersonaId)) {
      return;
    }
    // Mark locally first so a concurrent refresh (messages changing mid-await)
    // never re-renders the card we are closing.
    handledTriggerIds.current.add(trigger.id);
    setActiveTrigger(null);
    if (status === 'sent') {
      if (!facts || !activePersonaId) return;
      const messageStore = new MessageStore(facts.database);
      try {
        // Append first because marking sent before a failed insert would lose the message.
        // Keep extracted = 0 so the next dream reads this as a normal assistant turn.
        await messageStore.append(activePersonaId, 'assistant', trigger.precomputedMessage ?? trigger.eventSummary);
      } catch {
        handledTriggerIds.current.delete(trigger.id);
        return refreshTriggers();
      }
    }
    if (triggerStore) {
      try {
        await triggerStore.markStatus(trigger.id, status);
      } catch {
        // Local guard already prevents this session from showing it again.
      }
    }
    // Refresh the chat even if markStatus failed. New messages also refresh the cards.
    if (status === 'sent') return refreshState().catch(refreshTriggers);
    await refreshTriggers();
  };

  const send = async (raw?: string) => {
    const text = (raw ?? input).trim();
    if (!text || busy || busyRef.current || !orchestrator) return;
    setFailure(null);
    setInput('');
    markBusy(true);
    setStreaming('');
    try {
      await orchestrator.send(text, { onToken: partial => setStreaming(partial) });
      await refreshState();
    } catch (e) {
      if (isStopError(e)) {
        // Stopping is intentional: show whatever streamed, never an error.
        await refreshState().catch(() => undefined);
        return;
      }
      // The orchestrator drops the half-written user turn, so retrying the same
      // text appends exactly one user message.
      setFailure({ message: readableSendError(e), retryText: text });
    } finally {
      setStreaming(null);
      markBusy(false);
    }
  };

  const stopGenerating = async () => {
    if (!orchestrator) return;
    try {
      await orchestrator.stop();
    } catch {
      // The promise from send() settles with whatever streamed; nothing to do.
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
      ...(adoptSnippetToPersona
        ? [
            {
              text: '采纳到当前人设卡',
              onPress: async () => {
                const ok = await adoptSnippetToPersona(m.content);
                if (ok) {
                  Alert.alert('已采纳', '已将该内容追加到当前人设卡的「对话采纳」分栏。');
                }
              },
            },
          ]
        : []),
    ];
    if (m.role === 'assistant') {
      actions.push(
        {
          text: '重新生成',
          onPress: async () => {
            // The menu can be opened while a send is still streaming, so check
            // both the rendered state and the synchronous ref before starting.
            if (busy || busyRef.current) return;
            setFailure(null);
            markBusy(true);
            setStreaming('');
            try {
              await orchestrator.regenerate(m.id, { onToken: p => setStreaming(p) });
              await refreshState();
            } catch (e) {
              if (isStopError(e)) {
                await refreshState().catch(() => undefined);
              } else {
                setFailure({ message: readableSendError(e), retryText: null });
              }
            } finally {
              setStreaming(null);
              markBusy(false);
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
    if (!editing || !orchestrator) return;
    try {
      await orchestrator.editReply(editing.id, editDraft);
      await refreshState();
      setEditing(null);
    } catch (e) {
      Alert.alert('保存失败', e instanceof Error ? e.message : String(e));
    }
  };

  const triggerDream = async () => {
    const r = await runDreamNow();
    if (!r) return;
    // Only an undefined reason means the cycle actually ran. Every skip gets
    // honest copy: none of them may claim "完成" or report extracted counts.
    switch (r.skippedReason) {
      case 'mock_engine':
        Alert.alert('记忆整理', '演示模式下不进行记忆提炼，下载本地模型后自动开始。');
        return;
      case 'no_messages':
        Alert.alert('记忆整理', '当前没有需要整理的对话。');
        return;
      case 'preempted':
        Alert.alert('记忆整理', '对话优先，本次整理已让出模型，稍后会自动重试。');
        return;
      case 'mutex_denied':
        Alert.alert('记忆整理', '引擎正忙，稍后再试。');
        return;
      default:
        Alert.alert('记忆整理完成', `处理 ${r.processedMessages} 条消息，提取 ${r.facts.length} 条事实。`);
    }
  };

  const moodLabel = persona ? moodLabelFromValence(persona.moodValence) : '平静';
  const triggerAge = activeTrigger ? relativeDayLabel(activeTrigger.triggerAt, Date.now()) : '';
  const displayData: Message[] =
    streaming !== null
      ? [...messages, { id: '__stream__', personaId: '', role: 'assistant', content: streaming || '…', extracted: false, createdAt: Date.now() }]
      : messages;

  return (
    <View style={styles.flex}>
      <View style={styles.header}>
        <View style={styles.headerLeft}>
          <View style={[styles.moodDot, (persona?.moodValence ?? 0) >= 0 ? styles.moodPos : styles.moodNeg]} />
          <Text style={styles.headerText}>
            {persona?.name ?? 'Aki'} · {moodLabel}
          </Text>
        </View>
        <View style={styles.headerRight}>
          <View style={[styles.memDot, memoryHealthy ? styles.memOk : styles.memWarn]} />
          <TouchableOpacity onPress={triggerDream} style={styles.dreamBtn}>
            <Text style={styles.dreamText}>整理记忆</Text>
          </TouchableOpacity>
        </View>
      </View>

      {activeTrigger && (
        <View style={styles.triggerCard} testID="proactive-trigger-card">
          <TouchableOpacity
            activeOpacity={0.85}
            onPress={() => resolveTrigger(activeTrigger, 'sent')}
            style={styles.triggerMain}>
            <Text style={styles.triggerLabel}>主动关怀</Text>
            <Text style={styles.triggerText}>
              {activeTrigger.precomputedMessage ?? activeTrigger.eventSummary}
            </Text>
            {triggerAge !== '' && (
              <Text style={styles.triggerAge} testID="proactive-trigger-age">
                {triggerAge}
              </Text>
            )}
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => resolveTrigger(activeTrigger, 'dismissed')}
            style={styles.triggerClose}
            testID="proactive-trigger-dismiss">
            <Text style={styles.triggerCloseText}>关闭</Text>
          </TouchableOpacity>
        </View>
      )}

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

      {failure && (
        <View style={styles.errorRow} testID="chat-send-error">
          <Text style={styles.errorText}>{failure.message}</Text>
          {failure.retryText !== null && (
            <TouchableOpacity
              onPress={() => send(failure.retryText ?? undefined)}
              disabled={busy}
              style={styles.errorBtn}>
              <Text style={styles.errorRetry}>重试</Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity onPress={() => setFailure(null)} style={styles.errorBtn}>
            <Text style={styles.muted}>关闭</Text>
          </TouchableOpacity>
        </View>
      )}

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
          onSubmitEditing={() => send()}
        />
        {busy ? (
          <TouchableOpacity onPress={stopGenerating} style={styles.stop}>
            <Text style={styles.stopText}>停止</Text>
          </TouchableOpacity>
        ) : (
          <TouchableOpacity onPress={() => send()} style={styles.send}>
            <Text style={styles.text}>发送</Text>
          </TouchableOpacity>
        )}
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
  moodPos: { backgroundColor: '#9fd8c0' },
  moodNeg: { backgroundColor: '#f2b880' },
  memDot: { width: 8, height: 8, borderRadius: 4 },
  memOk: { backgroundColor: '#4ade80' },
  memWarn: { backgroundColor: '#f87171' },
  headerText: { color: '#eee', fontSize: 16, fontWeight: '500' },
  dreamBtn: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 12, backgroundColor: '#23262e' },
  dreamText: { color: '#c4b5fd', fontSize: 12 },
  triggerCard: { flexDirection: 'row', alignItems: 'center', marginHorizontal: 10, marginTop: 8, paddingLeft: 12, paddingRight: 6, paddingVertical: 10, borderRadius: 12, backgroundColor: '#23262e', borderWidth: StyleSheet.hairlineWidth, borderColor: '#3a3f4d' },
  triggerMain: { flex: 1 },
  triggerLabel: { color: '#9fd8c0', fontSize: 11, letterSpacing: 1, marginBottom: 3 },
  triggerText: { color: '#eee', fontSize: 14, lineHeight: 20 },
  triggerAge: { color: '#777', fontSize: 11, marginTop: 3 },
  triggerClose: { paddingHorizontal: 8, paddingVertical: 4 },
  triggerCloseText: { color: '#888', fontSize: 13 },
  bubble: { marginVertical: 4, padding: 10, borderRadius: 12, maxWidth: '82%' },
  user: { alignSelf: 'flex-end', backgroundColor: '#3a2f55' },
  bot: { alignSelf: 'flex-start', backgroundColor: '#23262e' },
  text: { color: '#eee', fontSize: 15, lineHeight: 21 },
  inputRow: { flexDirection: 'row', padding: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: '#262a34' },
  input: { flex: 1, color: '#eee', backgroundColor: '#1c1f26', borderRadius: 20, paddingHorizontal: 14, paddingVertical: 8 },
  send: { justifyContent: 'center', paddingHorizontal: 14 },
  stop: { justifyContent: 'center', paddingHorizontal: 14 },
  stopText: { color: '#f2b880', fontSize: 15, fontWeight: '600' },
  errorRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginHorizontal: 10, marginBottom: 6, padding: 10, borderRadius: 10, backgroundColor: '#3a2027', borderWidth: StyleSheet.hairlineWidth, borderColor: '#7a3b47' },
  errorText: { flex: 1, color: '#f5b8c1', fontSize: 13, lineHeight: 18 },
  errorBtn: { paddingHorizontal: 8, paddingVertical: 4 },
  errorRetry: { color: '#f5b8c1', fontSize: 13, fontWeight: '600' },
  modalBg: { flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'center', padding: 20 },
  modalCard: { backgroundColor: '#1c1f26', borderRadius: 14, padding: 16 },
  modalTitle: { color: '#eee', fontSize: 16, fontWeight: '600', marginBottom: 10 },
  modalInput: { color: '#eee', backgroundColor: '#111318', borderRadius: 8, padding: 10, minHeight: 80, textAlignVertical: 'top' },
  modalActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 16, marginTop: 12 },
  modalBtn: { padding: 6 },
  muted: { color: '#888', fontSize: 14 },
  accent: { color: '#e8c3ff', fontSize: 14, fontWeight: '600' },
});
