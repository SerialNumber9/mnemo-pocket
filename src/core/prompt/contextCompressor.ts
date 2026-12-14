import type { InferenceEngine } from '../inference/InferenceEngine';
import type { ChatTurn } from '../prompt/assembler';

export const MAX_ROLLING_SUMMARY_CHARS = 240;

/**
 * Incrementally compresses older dialogue turns that fall out of the sliding
 * window into a compact rolling summary, keeping multi-hundred-turn chats
 * seamless without starting a new session.
 */
export async function compressDroppedTurns(
  engine: InferenceEngine,
  previousSummary: string | null,
  droppedTurns: ChatTurn[],
  opts: { useHeuristicFallback?: boolean } = {},
): Promise<string> {
  if (droppedTurns.length === 0) return previousSummary ?? '';

  const snippet = droppedTurns
    .slice(-12)
    .map(t => `${t.role === 'user' ? '用户' : '角色'}：${t.content.trim().slice(0, 80)}`)
    .join('\n');

  if (opts.useHeuristicFallback || !engine.loaded) {
    return heuristicCompress(previousSummary, droppedTurns);
  }

  const prompt =
    '<|im_start|>system\n你是对话上下文压缩助手。请将「已有摘要」与「即将滑出窗口的旧对话」合并浓缩为一段不超过 160 字的连贯中文摘要，保留关键事件、约定、情绪与未完结话题，不要分点或废话。<|im_end|>\n' +
    `<|im_start|>user\n[已有摘要]\n${previousSummary?.trim() || '无'}\n\n[旧对话]\n${snippet}<|im_end|>\n` +
    '<|im_start|>assistant\n<think>\n\n</think>\n\n';

  try {
    const res = await engine.complete({
      prompt,
      maxTokens: 200,
      temperature: 0.2,
    });
    const out = res.text.trim().slice(0, MAX_ROLLING_SUMMARY_CHARS);
    return out || heuristicCompress(previousSummary, droppedTurns);
  } catch {
    return heuristicCompress(previousSummary, droppedTurns);
  }
}

export function heuristicCompress(
  previousSummary: string | null,
  droppedTurns: ChatTurn[],
): string {
  const parts: string[] = [];
  if (previousSummary?.trim()) {
    parts.push(previousSummary.trim());
  }
  for (const t of droppedTurns.slice(-4)) {
    const clean = t.content.replace(/\s+/g, ' ').trim().slice(0, 40);
    if (clean) parts.push(`${t.role === 'user' ? '用户' : '角色'}提到：${clean}`);
  }
  const merged = parts.join('；');
  if (merged.length <= MAX_ROLLING_SUMMARY_CHARS) return merged;
  return merged.slice(merged.length - MAX_ROLLING_SUMMARY_CHARS);
}
