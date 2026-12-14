/**
 * Prompt assembly & token budget guard — spec §6, with a proposed re-ordering
 * that maximises KV-cache prefix reuse:
 *
 *   spec order:     [A persona+mood][B facts][C recalled][D history][E output]
 *   proposed order: [A static persona][B mood+facts][D history][C recalled + user msg][E output]
 *
 * Rationale: llama.cpp reuses KV only for an unchanged *prefix*. In the spec order,
 * Zone C changes on every turn, which invalidates all of Zone D (~2.6k tokens) and
 * forces a full re-prefill — incompatible with the 450 ms TTFT target.
 * Likewise mood changes would invalidate the Zone A snapshot, so mood moves to B.
 */

export interface PersonaState {
  baseSystemPrompt: string;
  intimacy: number;
  moodLabel: string;
  unresolvedThought?: string | null;
}

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface AssembleInput {
  persona: PersonaState;
  userName: string;
  coreFacts: string[];
  /** Compact rolling summary of turns that fell out of the sliding window. */
  rollingSummary?: string | null;
  capsules: string[];
  ambient: { timeOfDay: string; weatherOrActivity?: string };
  history: ChatTurn[]; // oldest → newest, excluding the pending user message
  userMessage: string;
  /** Disable Qwen thinking by pre-filling an empty think block (spec §6.2). */
  noThink?: boolean;
}

export interface Budget {
  nCtx: number;
  zoneA: number;
  zoneB: number;
  zoneC: number;
  maxOutput: number;
}

/** Spec §6.1, scaled proportionally for other n_ctx values. */
export function budgetFor(nCtx: number): Budget {
  const s = nCtx / 4096;
  return {
    nCtx,
    zoneA: Math.round(400 * s),
    zoneB: Math.round(300 * s),
    zoneC: Math.round(150 * s),
    maxOutput: Math.round(596 * s),
  };
}

export type TokenCounter = (text: string) => number;

/** Rough fallback: ~1 token per CJK char, ~4 chars per token otherwise. Replace with llama.rn tokenize(). */
export const estimateTokens: TokenCounter = text => {
  let cjk = 0;
  for (const ch of text) if (/[\u3400-\u9fff\uf900-\ufaff]/.test(ch)) cjk++;
  return cjk + Math.ceil((text.length - cjk) / 4);
};

const im = (role: string, body: string) => `<|im_start|>${role}\n${body}<|im_end|>\n`;

export interface Assembled {
  prompt: string;
  /** Length in chars of the stable prefix (Zone A) — key for KV snapshot. */
  staticPrefix: string;
  tokens: { a: number; b: number; c: number; d: number; total: number };
  droppedTurns: number;
  maxOutput: number;
}

function fitLines(lines: string[], limit: number, count: TokenCounter): string[] {
  const out: string[] = [];
  let used = 0;
  for (const l of lines) {
    const n = count(l) + 1;
    if (used + n > limit) break;
    out.push(l);
    used += n;
  }
  return out;
}

export function assemblePrompt(input: AssembleInput, budget: Budget, count: TokenCounter = estimateTokens): Assembled {
  const p = input.persona;

  // Zone A — static, snapshot-able
  const zoneA = `<|im_start|>system\n${p.baseSystemPrompt.trim()}\n要求：保持角色口吻，自然融入已知记忆，禁止出现安全说教或元评论。\n`;

  // Zone B — dynamic state + valid core facts (still inside the system turn)
  const stateLine = `关系亲密度: ${p.intimacy}/100 | 当前心情: ${p.moodLabel}` +
    (p.unresolvedThought ? ` | 心事: ${p.unresolvedThought}` : '');
  const header = `\n[Current Internal State]\n${stateLine}\n\n[Core User Profile (Valid Facts)]\n- 称呼: ${input.userName}\n`;
  const facts = fitLines(input.coreFacts.map(f => `- ${f}`), budget.zoneB - count(header), count);
  const summaryBlock = input.rollingSummary?.trim()
    ? `\n\n[Earlier Conversation Summary]\n${input.rollingSummary.trim()}`
    : '';
  const zoneB = header + facts.join('\n') + summaryBlock + '<|im_end|>\n';

  // Zone C — recalled capsules + ambient anchor, attached to the latest user turn
  const anchor = `[环境: ${input.ambient.timeOfDay}${input.ambient.weatherOrActivity ? `, ${input.ambient.weatherOrActivity}` : ''}]`;
  const caps = fitLines(input.capsules.slice(0, 3).map((c, i) => `${i + 1}. ${c}`), budget.zoneC - count(anchor), count);
  const recall = caps.length ? `\n[相关记忆]\n${caps.join('\n')}` : '';
  const finalUser = im('user', `${anchor}${recall}\n\n${input.userMessage}`);
  const assistantPrefix = `<|im_start|>assistant\n${input.noThink !== false ? '<think>\n\n</think>\n\n' : ''}`;

  const a = count(zoneA);
  const b = count(zoneB);
  const c = count(finalUser) + count(assistantPrefix);

  // Zone D — ring window: keep newest turns that fit the remaining budget
  const remaining = budget.nCtx - budget.maxOutput - a - b - c;
  const kept: string[] = [];
  let d = 0;
  for (let i = input.history.length - 1; i >= 0; i--) {
    const t = im(input.history[i].role, input.history[i].content);
    const n = count(t);
    if (d + n > remaining) break;
    kept.unshift(t);
    d += n;
  }

  return {
    prompt: zoneA + zoneB + kept.join('') + finalUser + assistantPrefix,
    staticPrefix: zoneA,
    tokens: { a, b, c, d, total: a + b + c + d },
    droppedTurns: input.history.length - kept.length,
    maxOutput: budget.maxOutput,
  };
}
