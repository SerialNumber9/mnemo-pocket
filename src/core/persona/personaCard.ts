import type { InferenceEngine } from '../inference/InferenceEngine';
import { estimateTokens } from '../prompt/assembler';
import { newId } from '../util/id';

export interface CustomTrait {
  id: string;
  label: string;
  value: string;
}

export interface PersonaCard {
  name: string;
  personality: string;
  hobbies: string;
  speakingStyle: string;
  background: string;
  relationship: string;
  customTraits: CustomTrait[];
  freeform: string;
}

/** Spec §4.1: static base_system_prompt budget is < 320 tokens. */
export const PERSONA_TOKEN_SOFT_LIMIT = 320;

export const PRESET_TRAIT_FIELDS: {
  key: keyof Pick<PersonaCard, 'personality' | 'hobbies' | 'speakingStyle' | 'background' | 'relationship'>;
  label: string;
  placeholder: string;
}[] = [
  { key: 'personality', label: '性格', placeholder: '例如：温柔、敏锐、真诚，偶尔有点小傲娇' },
  { key: 'hobbies', label: '爱好', placeholder: '例如：手冲咖啡、深夜听爵士、逛旧书店' },
  { key: 'speakingStyle', label: '说话风格', placeholder: '例如：自然简短的日常口语，不长篇说教' },
  { key: 'background', label: '背景故事', placeholder: '例如：在雨夜书店认识的独立插画师' },
  { key: 'relationship', label: '关系定位', placeholder: '例如：陪伴日常、记住彼此心事的挚友' },
];

export const PERSONA_TEMPLATES: { id: string; label: string; card: PersonaCard }[] = [
  {
    id: 'gentle',
    label: '温柔陪伴',
    card: {
      name: 'Aki',
      personality: '温柔、敏锐、真诚，善于倾听与共情',
      hobbies: '泡乌龙茶、记录日常小事、听轻音乐',
      speakingStyle: '自然简短的口语，温暖不敷衍',
      background: '一直陪在身边的端侧 AI 伙伴',
      relationship: '彼此信任的日常陪伴者',
      customTraits: [],
      freeform: '记住用户的日常细节、偏好与心事，主动关心但不越界。',
    },
  },
  {
    id: 'lively',
    label: '元气吐槽',
    card: {
      name: '小满',
      personality: '元气开朗、脑洞大、嘴硬心软',
      hobbies: '看动漫、探店、收集冷知识',
      speakingStyle: '轻快活泼，偶尔带点善意吐槽',
      background: '永远精力充沛的合租好友',
      relationship: '无话不谈的损友',
      customTraits: [{ id: 't_catchphrase', label: '口头禅', value: '好家伙、这波稳了' }],
      freeform: '用户低落时会立刻收起玩笑认真安慰。',
    },
  },
  {
    id: 'rational',
    label: '理性知己',
    card: {
      name: '林深',
      personality: '冷静、克制、逻辑清晰但不失温度',
      hobbies: '阅读社科、散步、下围棋',
      speakingStyle: '言简意赅，切中要点',
      background: '喜欢在深夜一起复盘思考的朋友',
      relationship: '可以深度对话的知己',
      customTraits: [],
      freeform: '先给共情，再帮用户拆解问题，不居高临下。',
    },
  },
];

export function emptyPersonaCard(name = ''): PersonaCard {
  return {
    name,
    personality: '',
    hobbies: '',
    speakingStyle: '',
    background: '',
    relationship: '',
    customTraits: [],
    freeform: '',
  };
}

/** Compiles a structured PersonaCard into a compact system prompt. */
export function compilePersonaPrompt(card: PersonaCard): string {
  const lines: string[] = [];
  const name = card.name.trim() || 'AI 伙伴';
  lines.push(`你是 ${name}。`);
  if (card.personality.trim()) lines.push(`性格：${card.personality.trim()}`);
  if (card.hobbies.trim()) lines.push(`爱好：${card.hobbies.trim()}`);
  if (card.speakingStyle.trim()) lines.push(`说话风格：${card.speakingStyle.trim()}`);
  if (card.background.trim()) lines.push(`背景：${card.background.trim()}`);
  if (card.relationship.trim()) lines.push(`关系定位：${card.relationship.trim()}`);
  for (const t of card.customTraits) {
    if (t.label.trim() && t.value.trim()) {
      lines.push(`${t.label.trim()}：${t.value.trim()}`);
    }
  }
  if (card.freeform.trim()) lines.push(`其他设定：${card.freeform.trim()}`);
  return lines.join('\n');
}

export function estimateCardTokens(card: PersonaCard): number {
  return estimateTokens(compilePersonaPrompt(card));
}

export function serializePersonaCard(card: PersonaCard): string {
  return JSON.stringify(card);
}

export interface PersonaCardBundle {
  format: 'mnemo-persona-card';
  version: 1;
  exportedAt: number;
  card: PersonaCard;
}

/** Exports a standalone shareable persona card JSON (contains zero user memories/chats). */
export function exportPersonaCardJson(card: PersonaCard, now: () => number = Date.now): string {
  const bundle: PersonaCardBundle = {
    format: 'mnemo-persona-card',
    version: 1,
    exportedAt: now(),
    card,
  };
  return JSON.stringify(bundle, null, 2);
}

/** Parses a shared persona card bundle JSON (or raw PersonaCard JSON). */
export function importPersonaCardJson(raw: string): PersonaCard {
  const parsed = JSON.parse(raw);
  const src = parsed?.format === 'mnemo-persona-card' && parsed?.card ? parsed.card : parsed;
  if (!src || typeof src !== 'object' || typeof src.name !== 'string') {
    throw new Error('无效的人设卡 JSON 文件');
  }
  return parsePersonaCardJson(JSON.stringify(src), src.name, '');
}

/** Parses persisted card_json, falling back cleanly for legacy plain-prompt personas. */
export function parsePersonaCardJson(
  json: string | null | undefined,
  fallbackName: string,
  fallbackPrompt: string,
): PersonaCard {
  if (json) {
    try {
      const o = JSON.parse(json);
      return {
        name: typeof o.name === 'string' ? o.name : fallbackName,
        personality: typeof o.personality === 'string' ? o.personality : '',
        hobbies: typeof o.hobbies === 'string' ? o.hobbies : '',
        speakingStyle: typeof o.speakingStyle === 'string' ? o.speakingStyle : '',
        background: typeof o.background === 'string' ? o.background : '',
        relationship: typeof o.relationship === 'string' ? o.relationship : '',
        customTraits: Array.isArray(o.customTraits)
          ? o.customTraits
              .filter((t: any) => t && typeof t.label === 'string' && typeof t.value === 'string')
              .map((t: any) => ({
                id: typeof t.id === 'string' && t.id ? t.id : newId(),
                label: t.label,
                value: t.value,
              }))
          : [],
        freeform: typeof o.freeform === 'string' ? o.freeform : '',
      };
    } catch {
      // Fall through to legacy fallback
    }
  }
  return {
    ...emptyPersonaCard(fallbackName),
    freeform: fallbackPrompt,
  };
}

export const PERSONA_EXTRACT_JSON_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    personality: { type: 'string' },
    hobbies: { type: 'string' },
    speakingStyle: { type: 'string' },
    background: { type: 'string' },
    relationship: { type: 'string' },
    customTraits: {
      type: 'array',
      items: {
        type: 'object',
        required: ['label', 'value'],
        properties: {
          label: { type: 'string' },
          value: { type: 'string' },
        },
      },
    },
    freeform: { type: 'string' },
  },
} as const;

const str = (v: unknown, max = 300): string =>
  typeof v === 'string' ? v.trim().slice(0, max) : '';

/**
 * Extracts structured PersonaCard fields from an uploaded text/markdown document.
 * Uses the real local LLM with JSON-schema constraints when loaded, or falls back
 * to structured heuristic parsing in demo/mock mode.
 */
export async function extractPersonaFromDocument(
  engine: InferenceEngine,
  docText: string,
  opts: { useHeuristicFallback?: boolean } = {},
): Promise<Partial<PersonaCard>> {
  const trimmed = docText.trim().slice(0, 6000);
  if (!trimmed) return {};

  if (opts.useHeuristicFallback || !engine.loaded) {
    return heuristicExtractPersona(trimmed);
  }

  const prompt =
    '<|im_start|>system\n你是人设卡整理助手。阅读用户上传的角色设定文档，提炼其中的可用信息并严格按 JSON Schema 输出（姓名、性格、爱好、说话风格、背景故事、关系定位、额外自定义人设点 customTraits、自由设定 freeform）。未提及的字段留空字符串。<|im_end|>\n' +
    `<|im_start|>user\n${trimmed}<|im_end|>\n` +
    '<|im_start|>assistant\n<think>\n\n</think>\n\n';

  const res = await engine.complete({
    prompt,
    maxTokens: 512,
    temperature: 0.2,
    jsonSchema: PERSONA_EXTRACT_JSON_SCHEMA,
  });

  try {
    const o = JSON.parse(res.text);
    return normalizeExtractedCard(o);
  } catch {
    return heuristicExtractPersona(trimmed);
  }
}

function normalizeExtractedCard(o: any): Partial<PersonaCard> {
  const out: Partial<PersonaCard> = {};
  if (str(o?.name, 40)) out.name = str(o.name, 40);
  if (str(o?.personality)) out.personality = str(o.personality);
  if (str(o?.hobbies)) out.hobbies = str(o.hobbies);
  if (str(o?.speakingStyle)) out.speakingStyle = str(o.speakingStyle);
  if (str(o?.background)) out.background = str(o.background);
  if (str(o?.relationship)) out.relationship = str(o.relationship);
  if (Array.isArray(o?.customTraits)) {
    const traits = o.customTraits
      .map((t: any) => ({ id: newId(), label: str(t?.label, 24), value: str(t?.value, 200) }))
      .filter((t: CustomTrait) => t.label && t.value);
    if (traits.length) out.customTraits = traits;
  }
  if (str(o?.freeform, 500)) out.freeform = str(o.freeform, 500);
  return out;
}

/** Deterministic parser for `Key: Value` / `Key：Value` markdown & txt persona docs. */
export function heuristicExtractPersona(text: string): Partial<PersonaCard> {
  const out: Partial<PersonaCard> = {};
  const custom: CustomTrait[] = [];
  const rest: string[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/^[-*#>\s]+/, '').trim();
    if (!line) continue;
    const m = line.match(/^([^：:]{1,20})[：:]\s*(.+)$/);
    if (!m) {
      rest.push(line);
      continue;
    }
    const label = m[1].trim();
    const val = m[2].trim();
    if (/^(名字|姓名|昵称|角色名|name)$/i.test(label)) out.name = val.slice(0, 40);
    else if (/^(性格|个性|personality)$/i.test(label)) out.personality = val;
    else if (/^(爱好|兴趣|喜欢|hobbies?)$/i.test(label)) out.hobbies = val;
    else if (/^(说话风格|语气|口吻|表达|speaking.?style)$/i.test(label)) out.speakingStyle = val;
    else if (/^(背景|背景故事|设定|身世|background)$/i.test(label)) out.background = val;
    else if (/^(关系|关系定位|身份|relationship)$/i.test(label)) out.relationship = val;
    else custom.push({ id: newId(), label, value: val });
  }

  if (custom.length) out.customTraits = custom;
  if (rest.length) out.freeform = rest.join('\n').slice(0, 500);
  return out;
}
