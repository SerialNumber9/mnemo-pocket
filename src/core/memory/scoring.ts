/**
 * Hybrid retrieval scoring — spec §5.1.
 *
 * Score(m) = (0.65·S_vec + 0.35·S_bm25) · 2^(−Δt/H) · (1 + 0.15·ln(1 + C_access))
 */
export const W_VEC = 0.65;
export const W_BM25 = 0.35;
export const ACCESS_BOOST = 0.15;
export const DAY_MS = 86_400_000;

export const HALF_LIFE = { chitchat: 7, habit: 45, lifeEvent: 365, pinned: 365 } as const;

export interface Candidate {
  id: string;
  vecSim?: number; // raw cosine similarity [-1, 1]
  bm25?: number; // raw FTS5 bm25() — lower (more negative) is better
  occurredAt: number;
  halfLifeDays: number;
  accessCount: number;
}

export interface Scored extends Candidate {
  score: number;
  sVec: number;
  sBm25: number;
}

export function decay(deltaDays: number, halfLifeDays: number): number {
  if (halfLifeDays <= 0) return 0;
  return Math.pow(2, -Math.max(0, deltaDays) / halfLifeDays);
}

export function accessFactor(count: number): number {
  return 1 + ACCESS_BOOST * Math.log(1 + Math.max(0, count));
}

/** Min-max normalise BM25 within the candidate set; best match → 1. */
export function normaliseBm25(values: number[]): (v: number | undefined) => number {
  if (values.length === 0) return () => 0;
  const best = Math.min(...values);
  const worst = Math.max(...values);
  return v => {
    if (v === undefined) return 0;
    if (best === worst) return 1;
    return (worst - v) / (worst - best);
  };
}

export const normaliseCosine = (v: number | undefined) =>
  v === undefined ? 0 : Math.min(1, Math.max(0, (v + 1) / 2));

export function scoreCandidates(cands: Candidate[], now: number, topK = 3): Scored[] {
  const nb = normaliseBm25(cands.filter(c => c.bm25 !== undefined).map(c => c.bm25!));
  return cands
    .map(c => {
      const sVec = normaliseCosine(c.vecSim);
      const sBm25 = nb(c.bm25);
      const score =
        (W_VEC * sVec + W_BM25 * sBm25) *
        decay((now - c.occurredAt) / DAY_MS, c.halfLifeDays) *
        accessFactor(c.accessCount);
      return { ...c, sVec, sBm25, score };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);
}
