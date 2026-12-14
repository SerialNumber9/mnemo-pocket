/**
 * Background extraction output contract — spec §5.2.
 * Hand-written validator (no runtime deps) that clamps/repairs small-model output
 * instead of rejecting the whole batch.
 */
export interface ExtractionResult {
  mood_delta: { intimacy: number; trust: number; valence: number; unresolved_thought: string | null };
  facts: { entity: string; attribute: string; value: string; causal_context: string | null; confidence: number }[];
  episodic_capsule: string | null;
  importance: number;
  half_life_days: number;
  open_loop: { has_future_event: boolean; event_summary: string | null; suggested_trigger_offset_hours: number | null };
}

/** JSON schema passed to llama.rn `response_format` for grammar-constrained decoding. */
export const EXTRACTION_JSON_SCHEMA = {
  type: 'object',
  required: ['mood_delta', 'facts', 'episodic_capsule', 'importance', 'half_life_days', 'open_loop'],
  properties: {
    mood_delta: {
      type: 'object',
      properties: {
        intimacy: { type: 'integer' },
        trust: { type: 'integer' },
        valence: { type: 'number' },
        unresolved_thought: { type: ['string', 'null'] },
      },
    },
    facts: {
      type: 'array',
      items: {
        type: 'object',
        required: ['entity', 'attribute', 'value', 'confidence'],
        properties: {
          entity: { type: 'string' },
          attribute: { type: 'string' },
          value: { type: 'string' },
          causal_context: { type: ['string', 'null'] },
          confidence: { type: 'number' },
        },
      },
    },
    episodic_capsule: { type: ['string', 'null'] },
    importance: { type: 'number' },
    half_life_days: { type: 'number' },
    open_loop: {
      type: 'object',
      properties: {
        has_future_event: { type: 'boolean' },
        event_summary: { type: ['string', 'null'] },
        suggested_trigger_offset_hours: { type: ['number', 'null'] },
      },
    },
  },
} as const;

const clamp = (v: unknown, lo: number, hi: number, dflt: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : dflt;
const str = (v: unknown, max = 200): string | null =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;
/** snake_case ascii key so that the same attribute is matched across extractions. */
const key = (v: unknown) =>
  typeof v === 'string' ? v.trim().toLowerCase().replace(/[\s-]+/g, '_').slice(0, 64) : '';

export function parseExtraction(raw: string | object): ExtractionResult {
  const o: any = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const md = o?.mood_delta ?? {};
  const ol = o?.open_loop ?? {};
  const facts = Array.isArray(o?.facts) ? o.facts : [];
  return {
    mood_delta: {
      // Per-batch deltas are bounded to keep the state machine stable.
      intimacy: Math.round(clamp(md.intimacy, -5, 5, 0)),
      trust: Math.round(clamp(md.trust, -5, 5, 0)),
      valence: clamp(md.valence, -0.5, 0.5, 0),
      unresolved_thought: str(md.unresolved_thought, 30),
    },
    facts: facts
      .map((f: any) => ({
        entity: key(f?.entity),
        attribute: key(f?.attribute),
        value: str(f?.value) ?? '',
        causal_context: str(f?.causal_context),
        confidence: clamp(f?.confidence, 0, 1, 0.5),
      }))
      .filter((f: { entity: string; attribute: string; value: string }) => f.entity && f.attribute && f.value),
    episodic_capsule: str(o?.episodic_capsule, 120),
    importance: clamp(o?.importance, 0, 1, 0.5),
    half_life_days: clamp(o?.half_life_days, 1, 365, 30),
    open_loop: {
      has_future_event: ol.has_future_event === true && !!str(ol.event_summary),
      event_summary: str(ol.event_summary),
      suggested_trigger_offset_hours: ol.has_future_event ? clamp(ol.suggested_trigger_offset_hours, 0.5, 24 * 30, 24) : null,
    },
  };
}
