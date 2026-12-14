import React, { useEffect, useState } from 'react';
import {
  Alert,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  emptyPersonaCard,
  estimateCardTokens,
  exportPersonaCardJson,
  extractPersonaFromDocument,
  importPersonaCardJson,
  parsePersonaCardJson,
  PERSONA_TEMPLATES,
  PERSONA_TOKEN_SOFT_LIMIT,
  PRESET_TRAIT_FIELDS,
  type PersonaCard,
} from '../../core/persona/personaCard';
import { newId } from '../../core/util/id';
import { exportsDirFromModelsDir, nativeArchiveFileSystem } from '../../platform/memoryArchiveFile';
import { fallbackModelsDir, pickPersonaDocument } from '../../platform/modelDownloadBridge';
import { useApp } from '../context/AppContext';

export function PersonaCardEditor() {
  const {
    persona,
    activePersonaId,
    personas,
    validFacts,
    device,
    engine,
    usingMockEngine,
    switchPersona,
    savePersonaCard,
    createPersonaCard,
    deletePersonaCard,
    clearPersonaMemories,
  } = useApp();

  const [card, setCard] = useState<PersonaCard>(() =>
    persona
      ? parsePersonaCardJson(persona.cardJson, persona.name, persona.baseSystemPrompt)
      : emptyPersonaCard('Aki'),
  );
  const [creatingNew, setCreatingNew] = useState(false);
  const [newTraitLabel, setNewTraitLabel] = useState('');
  const [newTraitValue, setNewTraitValue] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [extracting, setExtracting] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (creatingNew || !persona) return;
    setCard(parsePersonaCardJson(persona.cardJson, persona.name, persona.baseSystemPrompt));
  }, [persona, creatingNew]);

  const tokenCount = estimateCardTokens(card);
  const overBudget = tokenCount > PERSONA_TOKEN_SOFT_LIMIT;

  const onSwitch = async (id: string) => {
    setCreatingNew(false);
    setNotice(null);
    const res = await switchPersona(id);
    if (!res.ok && res.reason !== 'same_persona') {
      setNotice(`切换失败：${res.reason}`);
    }
  };

  const onStartCreate = () => {
    setCreatingNew(true);
    setCard(emptyPersonaCard('新伙伴'));
    setNotice('正在创建新人设卡（保存后自动切换，记忆与其他人设完全隔离）');
  };

  const onAddCustomTrait = () => {
    const label = newTraitLabel.trim();
    const value = newTraitValue.trim();
    if (!label || !value) {
      setNotice('请填写自定义人设点的标题与内容');
      return;
    }
    setCard(prev => ({
      ...prev,
      customTraits: [...prev.customTraits, { id: newId(), label, value }],
    }));
    setNewTraitLabel('');
    setNewTraitValue('');
    setNotice(null);
  };

  const onUploadDoc = async () => {
    if (extracting) return;
    setExtracting(true);
    setNotice(null);
    try {
      const doc = await pickPersonaDocument();
      if (!doc) return;
      const extracted = await extractPersonaFromDocument(engine, doc.content, {
        useHeuristicFallback: usingMockEngine,
      });
      setCard(prev => ({
        name: extracted.name || prev.name,
        personality: extracted.personality || prev.personality,
        hobbies: extracted.hobbies || prev.hobbies,
        speakingStyle: extracted.speakingStyle || prev.speakingStyle,
        background: extracted.background || prev.background,
        relationship: extracted.relationship || prev.relationship,
        customTraits: extracted.customTraits
          ? [...prev.customTraits, ...extracted.customTraits]
          : prev.customTraits,
        freeform: extracted.freeform
          ? prev.freeform
            ? `${prev.freeform}\n${extracted.freeform}`
            : extracted.freeform
          : prev.freeform,
      }));
      setNotice(`已从「${doc.fileName}」提炼人设内容，请检查后点击保存`);
    } catch (err) {
      setNotice(`文档提炼失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExtracting(false);
    }
  };

  const onExportCard = async () => {
    setNotice(null);
    try {
      const modelsDir = fallbackModelsDir(device);
      if (!modelsDir) {
        setNotice('当前环境不支持导出文件');
        return;
      }
      const dir = exportsDirFromModelsDir(modelsDir);
      await nativeArchiveFileSystem.makeDirs(dir);
      const safe = (card.name.trim() || 'persona').replace(/[^a-zA-Z0-9_\u4e00-\u9fff-]/g, '_');
      const path = `${dir}/persona-${safe}-${Date.now()}.json`;
      await nativeArchiveFileSystem.writeTextFile(path, exportPersonaCardJson(card));
      setNotice(`已导出人设卡（不含私人记忆）：${path}`);
    } catch (err) {
      setNotice(`导出失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const onImportCard = async () => {
    setNotice(null);
    try {
      const doc = await pickPersonaDocument();
      if (!doc) return;
      const imported = importPersonaCardJson(doc.content);
      setCreatingNew(true);
      setCard(imported);
      setNotice(`已导入人设卡「${imported.name}」，点击下方保存即可创建并启用`);
    } catch (err) {
      setNotice(`导入人设卡失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const onClearMemories = () => {
    if (!activePersonaId || !clearPersonaMemories) return;
    Alert.alert(
      '清空此人设记忆',
      `确认清空「${persona?.name ?? '当前人设'}」的全部对话、画像与情景记忆？人设卡本身会保留。`,
      [
        { text: '取消', style: 'cancel' },
        {
          text: '清空',
          style: 'destructive',
          onPress: async () => {
            await clearPersonaMemories(activePersonaId);
            setNotice('已清空当前人设的全部记忆与对话');
          },
        },
      ],
    );
  };

  const onDeletePersona = () => {
    if (!activePersonaId || !deletePersonaCard) return;
    if (personas.length <= 1) {
      setNotice('至少需保留一张人设卡，无法删除');
      return;
    }
    Alert.alert(
      '删除人设卡',
      `确认删除「${persona?.name ?? '当前人设'}」及其全部隔离记忆？此操作不可撤销。`,
      [
        { text: '取消', style: 'cancel' },
        {
          text: '删除',
          style: 'destructive',
          onPress: async () => {
            const ok = await deletePersonaCard(activePersonaId);
            setNotice(ok ? '已删除人设卡并切换到其他伙伴' : '当前无法删除（请稍后再试）');
          },
        },
      ],
    );
  };

  const onSave = async () => {
    if (saving) return;
    setSaving(true);
    setNotice(null);
    try {
      if (creatingNew) {
        if (createPersonaCard) {
          await createPersonaCard(card);
          setCreatingNew(false);
          setNotice(`已创建并切换到「${card.name || '未命名人设'}」`);
        }
      } else if (activePersonaId && savePersonaCard) {
        await savePersonaCard(activePersonaId, card);
        setNotice('人设卡已保存（旧 KV 快照已自动失效，下轮对话立即生效）');
      }
    } catch (err) {
      setNotice(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <View style={styles.wrap}>
      {/* Multi-persona card switcher */}
      <View style={styles.card}>
        <View style={styles.rowBetween}>
          <Text style={styles.title}>多人设卡（记忆独立隔离）</Text>
          <TouchableOpacity testID="persona-create-btn" onPress={onStartCreate} style={styles.btnSmall}>
            <Text style={styles.btnSmallText}>+ 新建人设</Text>
          </TouchableOpacity>
        </View>
        <View style={styles.chipRow}>
          {personas.map(p => {
            const active = !creatingNew && p.id === activePersonaId;
            return (
              <TouchableOpacity
                key={p.id}
                testID={`persona-chip-${p.id}`}
                onPress={() => onSwitch(p.id)}
                style={[styles.chip, active && styles.chipActive]}
              >
                <Text style={[styles.chipText, active && styles.chipTextActive]}>
                  {p.name}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>
        <Text style={styles.meta}>
          当前人设独立画像：{validFacts.length} 条 · 切换人设卡将完全隔离对话、事实与情景记忆
        </Text>
      </View>

      {/* Templates & AI document extraction */}
      <View style={styles.card}>
        <View style={styles.rowBetween}>
          <Text style={styles.title}>快速填充 / AI 提炼</Text>
          <TouchableOpacity
            testID="persona-upload-doc"
            disabled={extracting}
            onPress={onUploadDoc}
            style={styles.btnAccent}
          >
            <Text style={styles.btnText}>{extracting ? 'AI 提炼中…' : '上传文档提炼'}</Text>
          </TouchableOpacity>
        </View>
        <View style={styles.chipRow}>
          {PERSONA_TEMPLATES.map(tpl => (
            <TouchableOpacity
              key={tpl.id}
              onPress={() => {
                setCard({ ...tpl.card, customTraits: [...tpl.card.customTraits] });
                setNotice(`已套用「${tpl.label}」模板`);
              }}
              style={styles.chip}
            >
              <Text style={styles.chipText}>{tpl.label}</Text>
            </TouchableOpacity>
          ))}
        </View>
        <Text style={styles.meta}>
          支持上传 .txt / .md / .json 角色设定文档，由本地 AI 自动提炼并填入下方各分栏。
        </Text>
      </View>

      {/* Preset trait fields */}
      <View style={styles.card}>
        <Text style={styles.title}>{creatingNew ? '新建人设卡' : '人设卡编辑'}</Text>

        <Text style={styles.label}>角色名称</Text>
        <TextInput
          testID="persona-input-name"
          style={styles.input}
          value={card.name}
          placeholder="例如：Aki"
          placeholderTextColor="#666"
          onChangeText={v => setCard(prev => ({ ...prev, name: v }))}
        />

        {PRESET_TRAIT_FIELDS.map(f => (
          <View key={f.key} style={styles.fieldGroup}>
            <Text style={styles.label}>{f.label}</Text>
            <TextInput
              testID={`persona-input-${f.key}`}
              style={styles.input}
              value={card[f.key]}
              placeholder={f.placeholder}
              placeholderTextColor="#666"
              multiline
              onChangeText={v => setCard(prev => ({ ...prev, [f.key]: v }))}
            />
          </View>
        ))}
      </View>

      {/* Custom trait sections */}
      <View style={styles.card}>
        <Text style={styles.title}>自定义人设点分栏</Text>
        {card.customTraits.map(t => (
          <View key={t.id} style={styles.customBox}>
            <View style={styles.rowBetween}>
              <Text style={styles.label}>{t.label}</Text>
              <TouchableOpacity
                onPress={() =>
                  setCard(prev => ({
                    ...prev,
                    customTraits: prev.customTraits.filter(x => x.id !== t.id),
                  }))
                }
              >
                <Text style={styles.danger}>删除</Text>
              </TouchableOpacity>
            </View>
            <TextInput
              style={styles.input}
              value={t.value}
              multiline
              onChangeText={v =>
                setCard(prev => ({
                  ...prev,
                  customTraits: prev.customTraits.map(x => (x.id === t.id ? { ...x, value: v } : x)),
                }))
              }
            />
          </View>
        ))}
        <View style={styles.addTraitRow}>
          <TextInput
            testID="custom-trait-label"
            style={[styles.input, styles.traitLabelInput]}
            value={newTraitLabel}
            placeholder="分栏名（如：口头禅）"
            placeholderTextColor="#666"
            onChangeText={setNewTraitLabel}
          />
          <TextInput
            testID="custom-trait-value"
            style={[styles.input, styles.traitValueInput]}
            value={newTraitValue}
            placeholder="设定内容"
            placeholderTextColor="#666"
            onChangeText={setNewTraitValue}
          />
        </View>
        <TouchableOpacity testID="custom-trait-add" onPress={onAddCustomTrait} style={styles.btnSecondary}>
          <Text style={styles.btnText}>+ 添加人设分栏</Text>
        </TouchableOpacity>
      </View>

      {/* Freeform section */}
      <View style={styles.card}>
        <Text style={styles.title}>自由设定</Text>
        <TextInput
          testID="persona-input-freeform"
          style={[styles.input, styles.freeformInput]}
          value={card.freeform}
          placeholder="自由补充任何不在常见人设点中的规则、禁忌、世界观或互动偏好…"
          placeholderTextColor="#666"
          multiline
          onChangeText={v => setCard(prev => ({ ...prev, freeform: v }))}
        />
        <Text style={[styles.meta, overBudget && styles.warn]}>
          静态人设预算：约 {tokenCount} / {PERSONA_TOKEN_SOFT_LIMIT} tokens
          {overBudget ? '（建议精简，避免挤占长期记忆空间）' : ''}
        </Text>
        {notice && <Text style={styles.notice}>{notice}</Text>}
        <TouchableOpacity
          testID="persona-save-btn"
          disabled={saving}
          onPress={onSave}
          style={styles.btnPrimary}
        >
          <Text style={styles.btnText}>
            {saving ? '保存中…' : creatingNew ? '创建并启用此人设卡' : '保存人设卡'}
          </Text>
        </TouchableOpacity>
        <View style={styles.chipRow}>
          <TouchableOpacity testID="persona-export-btn" onPress={onExportCard} style={styles.chip}>
            <Text style={styles.chipText}>导出人设卡</Text>
          </TouchableOpacity>
          <TouchableOpacity testID="persona-import-btn" onPress={onImportCard} style={styles.chip}>
            <Text style={styles.chipText}>导入人设卡</Text>
          </TouchableOpacity>
          {!creatingNew && (
            <TouchableOpacity testID="persona-clear-mem-btn" onPress={onClearMemories} style={styles.chip}>
              <Text style={styles.danger}>清空此人设记忆</Text>
            </TouchableOpacity>
          )}
          {!creatingNew && personas.length > 1 && (
            <TouchableOpacity testID="persona-delete-btn" onPress={onDeletePersona} style={styles.chip}>
              <Text style={styles.danger}>删除此人设</Text>
            </TouchableOpacity>
          )}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 12 },
  card: { backgroundColor: '#1c1f26', borderRadius: 12, padding: 12, gap: 8 },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  title: { color: '#eee', fontSize: 15, fontWeight: '600' },
  label: { color: '#c4b5fd', fontSize: 13, fontWeight: '600' },
  meta: { color: '#888', fontSize: 12 },
  warn: { color: '#f87171' },
  notice: { color: '#9fd8c0', fontSize: 12 },
  danger: { color: '#f87171', fontSize: 12 },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { paddingVertical: 6, paddingHorizontal: 12, borderRadius: 16, backgroundColor: '#14171d' },
  chipActive: { borderWidth: 1, borderColor: '#c4b5fd', backgroundColor: '#2d2640' },
  chipText: { color: '#bbb', fontSize: 13 },
  chipTextActive: { color: '#e8c3ff', fontWeight: '600' },
  fieldGroup: { gap: 4 },
  customBox: { gap: 4, paddingTop: 4, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: '#2a2e38' },
  addTraitRow: { flexDirection: 'row', gap: 8 },
  traitLabelInput: { flex: 1 },
  traitValueInput: { flex: 2 },
  input: { color: '#eee', backgroundColor: '#111318', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8, fontSize: 14 },
  freeformInput: { minHeight: 90, textAlignVertical: 'top' },
  btnSmall: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 8, backgroundColor: '#2d2640' },
  btnSmallText: { color: '#e8c3ff', fontSize: 12, fontWeight: '600' },
  btnAccent: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8, backgroundColor: '#3a2f55' },
  btnSecondary: { paddingVertical: 8, borderRadius: 8, backgroundColor: '#2a2e38', alignItems: 'center' },
  btnPrimary: { paddingVertical: 11, borderRadius: 8, backgroundColor: '#4c3a75', alignItems: 'center' },
  btnText: { color: '#eee', fontSize: 14, fontWeight: '600' },
});
