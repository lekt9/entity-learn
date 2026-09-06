import { createHash } from "node:crypto";
import type { Memory, MemoryHit } from "../dist/index.js";

export const DATASET = {
  name: "LoCoMo-10",
  revision: "3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376",
  sha256: "79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4",
  url: "https://raw.githubusercontent.com/snap-research/locomo/3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376/data/locomo10.json",
  license: "CC-BY-NC-4.0",
};
export const CATEGORIES: Record<number, string> = { 1: "multi-hop", 2: "temporal", 3: "open-domain", 4: "single-hop", 5: "adversarial" };
export interface Turn { id: string; session: number; speaker: string; text: string; date: string; caption?: string }
export interface Question { question: string; category: number; evidence: string[] }
export interface Conversation { id: string; turns: Turn[]; questions: Question[] }
export interface Evidence { ids: string[]; normalized: boolean; skip: string | null }
export interface Metrics { recall: number; hit: number; allEvidence: number; reciprocalRank: number; precision: number }
export const hash = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const record = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("Expected dataset object");
  return v as Record<string, unknown>;
};
const text = (v: unknown): string => { if (typeof v !== "string") throw new Error("Expected dataset text"); return v; };

/** Deliberately ignores answers, supplied observations, event summaries, and session summaries. */
export function parseDataset(value: unknown): Conversation[] {
  if (!Array.isArray(value)) throw new Error("Expected conversation array");
  const seen = new Set<string>();
  return value.map(raw => {
    const row = record(raw); const id = text(row.sample_id);
    if (!/^[a-zA-Z0-9_-]+$/.test(id) || seen.has(id)) throw new Error("Invalid/duplicate conversation ID");
    seen.add(id);
    const conversation = record(row.conversation); const turns: Turn[] = []; const turnIds = new Set<string>();
    const sessions = Object.keys(conversation).filter(k => /^session_\d+$/.test(k)).sort((a, b) => Number(a.slice(8)) - Number(b.slice(8)));
    for (const key of sessions) {
      const rows = conversation[key]; if (!Array.isArray(rows)) throw new Error("Expected session array");
      for (const rawTurn of rows) {
        const turn = record(rawTurn); const dia = text(turn.dia_id);
        if (!/^D\d+:\d+$/.test(dia) || turnIds.has(dia)) throw new Error("Invalid/duplicate dialogue ID");
        turnIds.add(dia);
        turns.push({ id: dia, session: Number(key.slice(8)), speaker: text(turn.speaker), text: text(turn.text),
          date: text(conversation[`${key}_date_time`]), ...(typeof turn.blip_caption === "string" ? { caption: turn.blip_caption } : {}) });
      }
    }
    if (!Array.isArray(row.qa)) throw new Error("Expected QA array");
    const questions = row.qa.map(rawQuestion => {
      const q = record(rawQuestion);
      if (!Number.isInteger(q.category) || !CATEGORIES[Number(q.category)] || !Array.isArray(q.evidence) || !q.evidence.every(e => typeof e === "string"))
        throw new Error("Invalid QA annotation");
      return { question: text(q.question), category: Number(q.category), evidence: q.evidence as string[] };
    });
    return { id, turns, questions };
  });
}

/** Repair only explicit ID syntax/separators. Never guess a missing supporting turn. */
export function evidenceFor(q: Question, available: ReadonlySet<string>): Evidence {
  if (q.category === 5) return { ids: [], normalized: false, skip: "adversarial_not_a_retrieval_target" };
  if (!q.evidence.length) return { ids: [], normalized: false, skip: "no_evidence" };
  const ids: string[] = [];
  for (const field of q.evidence) {
    for (const part of field.trim().split(/[;,]\s*|\s+(?=D)/)) {
      const match = /^D:?(\d+):(\d+)$/.exec(part);
      if (!match) return { ids: [], normalized: false, skip: "malformed_evidence" };
      const id = `D${Number(match[1])}:${Number(match[2])}`;
      if (!available.has(id)) return { ids: [], normalized: false, skip: "missing_evidence_turn" };
      ids.push(id);
    }
  }
  const unique = [...new Set(ids)];
  return { ids: unique, normalized: JSON.stringify(unique) !== JSON.stringify(q.evidence), skip: null };
}
export function score(retrieved: readonly string[], relevant: readonly string[]): Metrics {
  const gold = new Set(relevant); if (!gold.size) throw new Error("Cannot score an empty gold set");
  const found = [...new Set(retrieved)]; const hits = found.filter(id => gold.has(id)).length;
  const first = found.findIndex(id => gold.has(id));
  return { recall: hits / gold.size, hit: Number(hits > 0), allEvidence: Number(hits === gold.size),
    reciprocalRank: first < 0 ? 0 : 1 / (first + 1), precision: found.length ? hits / found.length : 0 };
}
export function average(rows: Metrics[]): Metrics {
  if (!rows.length) throw new Error("No scored questions");
  return Object.fromEntries(Object.keys(rows[0]!).map(key => [key, rows.reduce((sum, row) => sum + row[key as keyof Metrics], 0) / rows.length])) as unknown as Metrics;
}
export function distribution(values: number[]) {
  if (!values.length) return { n: 0, mean: null, p50: null, p95: null, p99: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)]!;
  return { n: values.length, mean: values.reduce((a, b) => a + b, 0) / values.length, p50: percentile(.5), p95: percentile(.95), p99: percentile(.99), max: sorted.at(-1)! };
}
export const subjectOf = (id: string): string => `dialogue/${id}`;
export function ingest(memory: Pick<Memory, "remember">, conversation: Pick<Conversation, "id" | "turns">): Map<string, string> {
  const receipts = new Map<string, string>();
  for (const [index, turn] of conversation.turns.entries()) {
    const neighbors = [conversation.turns[index - 1], conversation.turns[index + 1]].filter(t => t && t.session === turn.session) as Turn[];
    const o = memory.remember({ subject: subjectOf(turn.id), type: "dialogue", kind: "episode", title: `${turn.speaker} — ${turn.date}`,
      payload: { dialogueId: turn.id, speaker: turn.speaker, sessionDate: turn.date, text: turn.text,
        ...(turn.caption === undefined ? {} : { imageCaption: turn.caption }) },
      links: neighbors.map(t => ({ subject: subjectOf(t.id), relation: "adjacent_turn" })),
    }, { key: `turn:${turn.id}`, producer: { kind: "tool", reference: `locomo:${DATASET.revision}/${conversation.id}/${turn.id}` } });
    receipts.set(o.id, turn.id);
  }
  return receipts;
}
export function dialogueIds(items: readonly MemoryHit[], receipts: ReadonlyMap<string, string>): string[] {
  return items.map(item => {
    const id = receipts.get(item.observation.id); if (!id) throw new Error("Retrieved a foreign or unregistered observation");
    return id;
  });
}
