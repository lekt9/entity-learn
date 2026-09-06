import { expect, test } from "bun:test";
import { Memory } from "../lib/index.js";
import { average, dialogueIds, distribution, evidenceFor, ingest, parseDataset, score, type Question } from "../benchmarks/locomo.ts";

const fixture = () => [{ sample_id: "fixture", conversation: { speaker_a: "Ada", speaker_b: "Ben",
  session_1_date_time: "8 May 2023", session_1: [
    { dia_id: "D1:1", speaker: "Ada", text: "We chose Take B." },
    { dia_id: "D1:2", speaker: "Ben", text: "Agreed.", blip_caption: "A sound desk" },
  ], session_2_date_time: "9 May 2023", session_2: [{ dia_id: "D2:1", speaker: "Ada", text: "A different day." }],
}, qa: [{ question: "What did we choose?", answer: "CANARYANSWERSECRETSENTINEL", category: 1, evidence: ["D1:1"] }],
  observation: "CANARYOBSERVATIONSENTINEL", session_summary: "CANARYSUMMARYSENTINEL", event_summary: "CANARYEVENTSENTINEL" }];

test("benchmark parsing/admission excludes answer and summary labels, with source-only graph edges", () => {
  const conversation = parseDataset(fixture())[0]!;
  const memory = new Memory({ path: ":memory:", scope: "fixture", clock: () => 1000 });
  try {
    const receipts = ingest(memory, conversation);
    for (const term of ["CANARYANSWERSECRETSENTINEL", "CANARYOBSERVATIONSENTINEL", "CANARYSUMMARYSENTINEL", "CANARYEVENTSENTINEL"])
      expect(memory.recall({ search: term }).items).toEqual([]);
    const result = memory.recall({ subject: "dialogue/D1:1", depth: 1 });
    expect(dialogueIds(result.items, receipts)).toEqual(["D1:1", "D1:2"]);
    expect(result.items[0]?.observation.supports).toEqual([]);
    expect(memory.recall({ subject: "dialogue/D2:1", depth: 1 }).items).toHaveLength(1);
    expect(memory.recall({ search: "sound desk" }).items).toHaveLength(1);
  } finally { memory.close(); }
});

test("retrieval metrics distinguish any evidence, fractional recall and full evidence coverage", () => {
  expect(score(["irrelevant", "a"], ["a", "b"])).toEqual({ recall: .5, hit: 1, allEvidence: 0, reciprocalRank: .5, precision: .5 });
  expect(score([], ["a"])).toEqual({ recall: 0, hit: 0, allEvidence: 0, reciprocalRank: 0, precision: 0 });
  expect(score(["a", "a"], ["a", "b"]).recall).toBe(.5);
  expect(score(["a", "b"], ["a", "b"]).allEvidence).toBe(1);
  expect(() => score([], [])).toThrow("empty gold");
});

test("evidence syntax repairs are explicit; absent evidence excludes the whole question", () => {
  const q = (evidence: string[], category = 1): Question => ({ evidence, category, question: "test" });
  const ids = new Set(["D1:3", "D2:1", "D11:26"]);
  expect(evidenceFor(q(["D1:3; D2:1", "D:11:26", "D1:03"]), ids)).toEqual({ ids: ["D1:3", "D2:1", "D11:26"], normalized: true, skip: null });
  expect(evidenceFor(q(["D1:3 D2:1"]), ids).ids).toEqual(["D1:3", "D2:1"]);
  expect(evidenceFor(q(["D1:3"]), ids).normalized).toBe(false);
  expect(evidenceFor(q(["D1:3", "D9:9"]), ids).skip).toBe("missing_evidence_turn");
  expect(evidenceFor(q(["D"]), ids).skip).toBe("malformed_evidence");
  expect(evidenceFor(q([]), ids).skip).toBe("no_evidence");
  expect(evidenceFor(q(["D1:3"], 5), ids).skip).toBe("adversarial_not_a_retrieval_target");
});

test("aggregation is per-question, with nearest-rank latency percentiles", () => {
  expect(average([score(["a"], ["a"]), score([], ["a", "b", "c"])]).recall).toBe(.5);
  expect(distribution([4, 1, 2, 3])).toEqual({ n: 4, mean: 2.5, p50: 2, p95: 4, p99: 4, max: 4 });
  expect(distribution([]).p50).toBeNull(); expect(() => average([])).toThrow("No scored");
});

test("invalid/duplicate dataset identities and foreign retrieved observations fail loudly", () => {
  const bad = fixture(); bad[0]!.sample_id = "../outside";
  expect(() => parseDataset(bad)).toThrow("conversation ID");
  const duplicate = fixture(); duplicate[0]!.conversation.session_1[1]!.dia_id = "D1:1";
  expect(() => parseDataset(duplicate)).toThrow("dialogue ID");
  const memory = new Memory({ path: ":memory:", scope: "other" });
  try {
    memory.remember({ subject: "foreign", title: "Foreign", type: "note", payload: "not in this corpus" },
      { key: "1", producer: { kind: "tool", reference: "fixture" } });
    expect(() => dialogueIds(memory.recall().items, new Map())).toThrow("foreign");
  } finally { memory.close(); }
});
