import React, { useCallback, useEffect, useMemo, useState } from 'react';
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
import type { SqlDriver } from '../../core/db/SqlDriver';
import { EpisodicStore, type EpisodicMemory } from '../../core/memory/episodicStore';
import type { FactNode } from '../../core/memory/factStore';
import {
  exportMemory as defaultExportMemory,
  importMemory as defaultImportMemory,
  type ImportSummary,
  type MemoryArchive,
} from '../../core/memory/memoryArchive';
import { moodLabelFromValence } from '../../core/memory/personaStore';
import {
  nativeArchiveFileSystem,
  listArchiveExports as defaultListArchiveExports,
  readArchiveFile,
  writeArchiveFile,
  type ArchiveExport,
  type ArchiveFileSystem,
} from '../../platform/memoryArchiveFile';
import { getMemoryDb } from '../../platform/opSqliteDriver';
import { PersonaCardEditor } from '../components/PersonaCardEditor';
import { useApp } from '../context/AppContext';

type SubTab = 'profile' | 'episodic' | 'uncertain' | 'locked' | 'timeline' | 'mood' | 'personas';

/** Chinese copy for each refused switch, keyed by the authoritative reason. */
const SWITCH_REFUSED_COPY: Record<string, string> = {
  generating: '正在生成回复，生成结束后再切换。',
  background_busy: '后台整理记忆中，稍后再切换。',
  unknown_persona: '人设不存在，可能已被删除。',
  not_ready: '记忆库尚未就绪，请稍后再试。',
  same_persona: '已经是当前人设。',
};

/** Local `YYYY-MM-DD HH:mm` — RN/Hermes ships no reliable Intl in every build. */
export function formatOccurredAt(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Injectable side of the backup actions, so the screen is testable without the
 * native FS or a real DB. Production callers use the defaults.
 */
export interface MemoryArchiveDeps {
  getDb: () => SqlDriver | null;
  exportMemory: (db: SqlDriver, personaId: string) => Promise<MemoryArchive>;
  importMemory: (db: SqlDriver, archive: MemoryArchive) => Promise<ImportSummary>;
  writeArchive: (archive: MemoryArchive) => Promise<string>;
  readArchive: (path: string) => Promise<MemoryArchive>;
  /** Lists existing exports for the import picker; defaults to the native listing. */
  listExports?: (modelsDir: string) => Promise<ArchiveExport[]>;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function summaryText(s: ImportSummary): string {
  const summary =
    `导入完成：事实 新增 ${s.factsAdded} / 跳过 ${s.factsSkipped}，` +
    `情景 新增 ${s.episodicAdded} / 跳过 ${s.episodicSkipped}，` +
    `触发器 新增 ${s.triggersAdded} / 跳过 ${s.triggersSkipped}，` +
    `人设 新增 ${s.personasAdded} / 跳过 ${s.personasSkipped}`;

  const dropped: string[] = [];
  if (s.supersededLinksDropped > 0) {
    dropped.push(`${s.supersededLinksDropped} 条事实取代关系`);
  }
  if (s.triggerSourceLinksDropped > 0) {
    dropped.push(`${s.triggerSourceLinksDropped} 条触发器对来源事实的引用`);
  }
  if (dropped.length === 0) return summary;
  return `${summary}。\n归档中缺少对应记录，未能恢复 ${dropped.join('、')}。`;
}

export function MemoryInspectorScreen({ deps }: { deps?: Partial<MemoryArchiveDeps> } = {}) {
  const {
    persona,
    activePersonaId,
    personas: personaOptions,
    validFacts,
    facts,
    device,
    refreshState,
    switchPersona,
    mutex,
    orchestrator,
  } = useApp();
  const [sub, setSub] = useState<SubTab>('personas');
  const [editing, setEditing] = useState<FactNode | null>(null);
  const [draft, setDraft] = useState('');
  const [timeline, setTimeline] = useState<{ title: string; nodes: FactNode[] } | null>(null);
  const [episodic, setEpisodic] = useState<EpisodicMemory[]>([]);
  const [uncertainFacts, setUncertainFacts] = useState<FactNode[]>([]);
  const [lockedFacts, setLockedFacts] = useState<FactNode[]>([]);

  // The runtime exposes no episodic store; the shared memory-core driver is
  // enough to construct a read/delete-only instance (no embeddings needed).
  const episodicStore = useMemo(
    () => (facts ? new EpisodicStore(facts.database, { vec: false }) : null),
    [facts],
  );

  const loadEpisodic = useCallback(async () => {
    if (!episodicStore || !activePersonaId) return;
    setEpisodic(await episodicStore.list(activePersonaId));
  }, [episodicStore, activePersonaId]);

  const loadUncertain = useCallback(async () => {
    if (!facts || !activePersonaId) return;
    setUncertainFacts(await facts.listUncertain(activePersonaId));
  }, [facts, activePersonaId]);

  const loadLocked = useCallback(async () => {
    if (!facts || !activePersonaId) return;
    setLockedFacts(await facts.listLocked(activePersonaId));
  }, [facts, activePersonaId]);

  useEffect(() => {
    loadEpisodic().catch(() => undefined);
    loadUncertain().catch(() => undefined);
    loadLocked().catch(() => undefined);
  }, [loadEpisodic, loadUncertain, loadLocked]);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveMessage, setArchiveMessage] = useState<string | null>(null);
  /** Personas added by the last import; drives the "查看人设" shortcut. */
  const [importedPersonasAdded, setImportedPersonasAdded] = useState(0);
  const [importOpen, setImportOpen] = useState(false);
  const [importPath, setImportPath] = useState('');
  const [listing, setListing] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [exportEntries, setExportEntries] = useState<ArchiveExport[]>([]);
  const [listingError, setListingError] = useState<string | null>(null);

  const fs: ArchiveFileSystem = nativeArchiveFileSystem;
  const listExports =
    deps?.listExports ?? ((modelsDir: string) => defaultListArchiveExports(modelsDir));
  const actions: MemoryArchiveDeps = {
    getDb: deps?.getDb ?? getMemoryDb,
    exportMemory: deps?.exportMemory ?? defaultExportMemory,
    importMemory: deps?.importMemory ?? defaultImportMemory,
    writeArchive:
      deps?.writeArchive ??
      (archive => {
        if (!device?.modelsDir) throw new Error('设备存储路径尚未就绪');
        return writeArchiveFile(archive, { fs, modelsDir: device.modelsDir }).then(r => r.path);
      }),
    readArchive: deps?.readArchive ?? (path => readArchiveFile(path, fs)),
  };

  const loadExportEntries = async () => {
    setListing('loading');
    setListingError(null);
    try {
      if (!device?.modelsDir) throw new Error('设备存储路径尚未就绪');
      setExportEntries(await listExports(device.modelsDir));
      setListing('ready');
    } catch (e) {
      setExportEntries([]);
      setListingError(errorMessage(e));
      setListing('error');
    }
  };

  const openImport = () => {
    setImportOpen(true);
    loadExportEntries().catch(() => undefined);
  };

  const exportArchive = async () => {
    const db = actions.getDb();
    if (!db) {
      setArchiveMessage('记忆库尚未就绪，请稍后再试');
      return;
    }
    if (!activePersonaId) {
      setArchiveMessage('记忆库尚未就绪');
      return;
    }
    setArchiveBusy(true);
    setArchiveMessage(null);
    try {
      const archive = await actions.exportMemory(db, activePersonaId);
      const path = await actions.writeArchive(archive);
      setArchiveMessage(`已导出到：${path}`);
    } catch (e) {
      setArchiveMessage(`导出失败：${errorMessage(e)}`);
    } finally {
      setArchiveBusy(false);
    }
  };

  const importArchive = async () => {
    const db = actions.getDb();
    if (!db) {
      setArchiveMessage('记忆库尚未就绪，请稍后再试');
      return;
    }
    setArchiveBusy(true);
    setArchiveMessage(null);
    try {
      const archive = await actions.readArchive(importPath.trim());
      const summary = await actions.importMemory(db, archive);
      setArchiveMessage(summaryText(summary));
      setImportOpen(false);
      // Import never switches the active persona; refresh only so the new
      // personas show up in the switch list below.
      await refreshState();
      setImportedPersonasAdded(summary.personasAdded);
    } catch (e) {
      setArchiveMessage(`导入失败：${errorMessage(e)}`);
    } finally {
      setArchiveBusy(false);
    }
  };

  const openHistory = async (f: FactNode) => {
    if (!facts || !activePersonaId) return;
    const nodes = await facts.history(activePersonaId, f.entity, f.attribute);
    setTimeline({ title: `${f.entity}.${f.attribute}`, nodes });
    setSub('timeline');
  };

  const saveEdit = async () => {
    if (editing && facts && activePersonaId && draft.trim()) {
      await facts.userEdit(activePersonaId, editing.entity, editing.attribute, draft.trim());
      await refreshState();
      await loadLocked();
    }
    setEditing(null);
  };

  // Switch is refused by AppContext itself; this is only the visible hint.
  // `mutex.current` is not reactive, so a stale screen may still show enabled —
  // the authoritative check is inside switchPersona.
  const switchBusy = mutex.current !== 'none' || (orchestrator?.isGenerating ?? false);

  const requestSwitch = async (id: string) => {
    const result = await switchPersona(id);
    if (!result.ok) {
      Alert.alert('无法切换人设', SWITCH_REFUSED_COPY[result.reason] ?? '暂时无法切换。');
    }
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
          await loadLocked();
        },
      },
    ]);
  };

  const deleteEpisodic = (m: EpisodicMemory) => {
    Alert.alert('删除情景胶囊', `确认删除「${m.capsule}」？`, [
      { text: '取消', style: 'cancel' },
      {
        text: '删除',
        style: 'destructive',
        onPress: async () => {
          await episodicStore?.remove(m.id);
          await loadEpisodic();
        },
      },
    ]);
  };

  const unlockFact = async (f: FactNode) => {
    if (!facts) return;
    await facts.unlock(f.id);
    await loadLocked();
    await refreshState();
  };

  const confirmFact = async (f: FactNode) => {
    if (!facts) return;
    try {
      await facts.confirmUncertain(f.id);
      await refreshState();
    } catch (e) {
      Alert.alert('无法采纳', errorMessage(e));
    }
    await loadUncertain();
  };

  const discardFact = async (f: FactNode) => {
    if (!facts) return;
    try {
      await facts.discardUncertain(f.id);
    } catch (e) {
      Alert.alert('无法丢弃', errorMessage(e));
    }
    await loadUncertain();
  };

  const uncertainTabs: [SubTab, string][] = [
    ['personas', `人设${personaOptions.length ? ` (${personaOptions.length})` : ''}`],
    ['profile', '有效画像'],
    ['episodic', '情景胶囊'],
    ['uncertain', `待确认${uncertainFacts.length ? ` (${uncertainFacts.length})` : ''}`],
    ['locked', '已锁定'],
    ['timeline', '演变时间线'],
    ['mood', '情绪仪表盘'],
  ];

  return (
    <View style={styles.root}>
      <View style={styles.subTabs}>
        {uncertainTabs.map(([k, label]) => (
          <TouchableOpacity key={k} onPress={() => setSub(k)} style={[styles.subTab, sub === k && styles.subTabActive]}>
            <Text style={[styles.subText, sub === k && styles.subTextActive]}>{label}</Text>
          </TouchableOpacity>
        ))}
      </View>

      <ScrollView contentContainerStyle={styles.body}>
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>备份与迁移</Text>
          <View style={styles.modalRow}>
            <TouchableOpacity onPress={exportArchive} disabled={archiveBusy}>
              <Text style={[styles.link, archiveBusy && styles.disabled]}>导出记忆</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={openImport} disabled={archiveBusy}>
              <Text style={[styles.link, archiveBusy && styles.disabled]}>导入记忆</Text>
            </TouchableOpacity>
          </View>
          {archiveMessage ? <Text style={styles.meta}>{archiveMessage}</Text> : null}
          {importedPersonasAdded > 0 ? (
            <TouchableOpacity onPress={() => setSub('personas')}>
              <Text style={styles.link}>查看人设 ({personaOptions.length})</Text>
            </TouchableOpacity>
          ) : null}
        </View>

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

        {sub === 'episodic' && (
          episodic.length === 0 ? (
            <Text style={styles.empty}>暂无情景胶囊，聊天后点击「整理记忆」即可生成。</Text>
          ) : (
            episodic.map(m => (
              <View key={m.id} style={styles.card}>
                <Text style={styles.val}>{m.capsule}</Text>
                <Text style={styles.meta}>
                  {formatOccurredAt(m.occurredAt)} · 重要度 {(m.importance * 100).toFixed(0)}% · 召回 {m.accessCount} 次
                </Text>
                <View style={styles.actionRow}>
                  <TouchableOpacity onPress={() => deleteEpisodic(m)}>
                    <Text style={styles.danger}>删除</Text>
                  </TouchableOpacity>
                </View>
              </View>
            ))
          )
        )}

        {sub === 'uncertain' && (
          uncertainFacts.length === 0 ? (
            <Text style={styles.empty}>暂无待确认的事实。低置信度的冲突提议会出现在这里。</Text>
          ) : (
            uncertainFacts.map(f => (
              <View key={f.id} style={styles.card}>
                <Text style={styles.key}>{f.entity}.{f.attribute}</Text>
                <Text style={styles.val}>{f.value}</Text>
                <Text style={styles.meta}>
                  置信度 {(f.confidence * 100).toFixed(0)}% · 低于自动覆盖阈值，待你决定
                  {f.causalContext ? ` · ${f.causalContext}` : ''}
                </Text>
                <View style={styles.actionRow}>
                  <TouchableOpacity onPress={() => confirmFact(f)}>
                    <Text style={styles.link}>采纳</Text>
                  </TouchableOpacity>
                  <TouchableOpacity onPress={() => discardFact(f)}>
                    <Text style={styles.danger}>丢弃</Text>
                  </TouchableOpacity>
                </View>
              </View>
            ))
          )
        )}

        {sub === 'locked' && (
          lockedFacts.length === 0 ? (
            <Text style={styles.empty}>暂无锁定的事实。手动编辑一条事实后会自动锁定。</Text>
          ) : (
            lockedFacts.map(f => (
              <View key={f.id} style={styles.card}>
                <Text style={styles.key}>{f.entity}.{f.attribute}</Text>
                <Text style={styles.val}>{f.value}</Text>
                <Text style={styles.meta}>
                  置信度 {(f.confidence * 100).toFixed(0)}% · 召回 {f.accessCount} 次
                  {f.causalContext ? ` · ${f.causalContext}` : ''}
                </Text>
                <View style={styles.actionRow}>
                  <TouchableOpacity onPress={() => unlockFact(f)}>
                    <Text style={styles.link}>解锁</Text>
                  </TouchableOpacity>
                  <TouchableOpacity onPress={() => deleteFact(f)}>
                    <Text style={styles.danger}>删除</Text>
                  </TouchableOpacity>
                </View>
              </View>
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

        {sub === 'personas' && (
          <>
            <PersonaCardEditor />
            {personaOptions.length === 0 ? (
              <Text style={styles.empty}>暂无人设。导入一份记忆备份后，人设会出现在这里。</Text>
            ) : (
              personaOptions.map(p => {
                const isActive = p.id === activePersonaId;
                return (
                  <View key={p.id} style={styles.card}>
                    <View style={styles.cardRow}>
                      <Text style={styles.val}>
                        {p.name}
                        {isActive ? ' · 当前' : ''}
                      </Text>
                      {isActive ? (
                        <Text style={styles.badge}>使用中</Text>
                      ) : (
                        <TouchableOpacity onPress={() => requestSwitch(p.id)} disabled={switchBusy}>
                          <Text style={[styles.link, switchBusy && styles.disabled]}>切换</Text>
                        </TouchableOpacity>
                      )}
                    </View>
                    <Text style={styles.meta}>{p.id}</Text>
                  </View>
                );
              })
            )}
          </>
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

      <Modal
        visible={importOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setImportOpen(false)}>
        <View style={styles.modalBg}>
          <View style={styles.modalCard}>
            <Text style={styles.sectionTitle}>导入记忆</Text>
            {listing === 'loading' ? <Text style={styles.meta}>正在读取…</Text> : null}
            {listing === 'error' ? (
              <Text style={styles.meta}>无法读取导出目录：{listingError}</Text>
            ) : null}
            {listing === 'ready' && exportEntries.length === 0 ? (
              <Text style={styles.meta}>exports 目录里还没有导出文件，先导出一份吧。</Text>
            ) : null}
            {listing === 'ready' && exportEntries.length > 0 ? (
              <ScrollView style={styles.archiveList}>
                {exportEntries.map(entry => (
                  <TouchableOpacity
                    key={entry.path}
                    style={styles.archiveRow}
                    onPress={() => setImportPath(entry.path)}>
                    <Text style={styles.archiveName} numberOfLines={1}>
                      {entry.name}
                    </Text>
                    <Text style={styles.meta}>{formatOccurredAt(entry.mtimeMs)}</Text>
                  </TouchableOpacity>
                ))}
              </ScrollView>
            ) : null}
            <Text style={styles.meta}>粘贴导出文件的完整路径（Android 不支持弹窗输入）。</Text>
            <TextInput
              style={styles.input}
              value={importPath}
              onChangeText={setImportPath}
              placeholder="/data/user/0/com.mnemopocket/files/exports/mnemo-export-....json"
              placeholderTextColor="#555"
              autoCapitalize="none"
              autoCorrect={false}
            />
            <View style={styles.modalRow}>
              <TouchableOpacity onPress={() => setImportOpen(false)} disabled={archiveBusy}>
                <Text style={styles.meta}>取消</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={importArchive} disabled={archiveBusy}>
                <Text style={[styles.link, archiveBusy && styles.disabled]}>开始导入</Text>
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
  subTabs: { flexDirection: 'row', padding: 8, gap: 4, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#262a34' },
  subTab: { flex: 1, alignItems: 'center', paddingVertical: 8, paddingHorizontal: 2, borderRadius: 8, backgroundColor: '#191c22' },
  subTabActive: { backgroundColor: '#2d2640' },
  subText: { color: '#888', fontSize: 11 },
  subTextActive: { color: '#e8c3ff', fontWeight: '600' },
  body: { padding: 12, gap: 10 },
  empty: { color: '#777', textAlign: 'center', marginTop: 40, fontSize: 14 },
  card: { backgroundColor: '#1c1f26', borderRadius: 12, padding: 12, gap: 6 },
  cardRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  key: { color: '#c4b5fd', fontSize: 13, fontWeight: '600' },
  val: { color: '#eee', fontSize: 15 },
  meta: { color: '#888', fontSize: 12 },
  link: { color: '#e8c3ff', fontSize: 13 },
  danger: { color: '#f08a8a', fontSize: 13 },
  actionRow: { flexDirection: 'row', justifyContent: 'flex-end', gap: 18, marginTop: 2 },
  disabled: { opacity: 0.4 },
  badge: { color: '#9fd8c0', fontSize: 12, fontWeight: '600' },
  sectionTitle: { color: '#eee', fontSize: 15, fontWeight: '600', marginBottom: 6 },
  meterWrap: { gap: 4, marginVertical: 4 },
  barBg: { height: 6, backgroundColor: '#2a2e38', borderRadius: 3, overflow: 'hidden' },
  barFill: { height: '100%', backgroundColor: '#a78bfa' },
  modalBg: { flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'center', padding: 20 },
  modalCard: { backgroundColor: '#1c1f26', borderRadius: 12, padding: 16, gap: 10 },
  input: { color: '#eee', backgroundColor: '#111318', borderRadius: 8, padding: 10 },
  archiveList: { maxHeight: 168 },
  archiveRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#262a34',
  },
  archiveName: { color: '#eee', fontSize: 13, flexShrink: 1 },
  modalRow: { flexDirection: 'row', justifyContent: 'flex-end', gap: 16 },
});
