import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { cpus, platform, release } from "node:os";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { Memory, type MemoryHit, type RecallInput } from "../dist/index.js";
import { DATASET, CATEGORIES, average, dialogueIds, distribution, evidenceFor, hash, ingest, parseDataset, score, type Metrics } from "./locomo.ts";

const root = resolve(import.meta.dirname, "..");
interface Config { suite: "locomo" | "systems"; dataset: string; out: string; conversations: number; questions: number }
const args = process.argv.slice(2); const cell = args.length === 1 && args[0] === "--cell";
const config: Config = { suite: "locomo", dataset: join(import.meta.dirname, ".cache/locomo10.json"),
  out: join(import.meta.dirname, "runs", new Date().toISOString().replaceAll(":", "-")), conversations: 10, questions: 1000 };
if (cell) {
  const input = JSON.parse(readFileSync("inputs/config.json", "utf8"));
  for (const key of Object.keys(input)) if (!["suite", "dataset", "conversations", "questions"].includes(key)) throw new Error(`Unknown cell input: ${key}`);
  Object.assign(config, input, { out: resolve("out") });
} else {
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]?.replace(/^--/, ""); const value = args[i + 1];
    if (!key || !Object.hasOwn(config, key) || value === undefined) throw new Error("Usage: --suite locomo|systems --dataset FILE --out DIR --conversations N --questions N");
    Object.assign(config, { [key]: ["conversations", "questions"].includes(key) ? Number(value) : value });
  }
}
if (!["locomo", "systems"].includes(config.suite) || !Number.isInteger(config.conversations) || config.conversations < 1 || config.conversations > 10 ||
    !Number.isInteger(config.questions) || config.questions < 1 || config.questions > 1000 || typeof config.dataset !== "string" || typeof config.out !== "string")
  throw new Error("Invalid benchmark configuration");
const out = resolve(config.out); mkdirSync(out, { recursive: true });
// Never append new results to a previous memory corpus or overwrite a prior report.
if (existsSync(join(out, "report.json")) || existsSync(join(out, "stores"))) throw new Error("Output already contains a run; choose a fresh --out directory");
mkdirSync(join(out, "stores"));
const storeBytes = () => readdirSync(join(out, "stores")).reduce((sum, name) => sum + statSync(join(out, "stores", name)).size, 0);
const timed = <T>(fn: () => T): { value: T; ms: number } => { const start = performance.now(); const value = fn(); return { value, ms: performance.now() - start }; };
const add = (counts: Record<string, number>, key: string) => { counts[key] = (counts[key] ?? 0) + 1; };
const codeFiles = ["package.json", ...readdirSync(join(root, "lib")).filter(f => f.endsWith(".ts")).map(f => `lib/${f}`),
  ...readdirSync(import.meta.dirname).filter(f => f.endsWith(".ts")).map(f => `benchmarks/${f}`)];
const code = Object.fromEntries(codeFiles.sort().map(f => [f, hash(readFileSync(join(root, f)))]));
const provenance = {
  schema: "entity-learn.memory-benchmark/v1", createdAt: new Date().toISOString(),
  runtime: { node: process.version, platform: platform(), osRelease: release(), cpu: cpus()[0]?.model },
  code: { commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(), sha256: hash(JSON.stringify(code)), files: code },
  modelCalls: 0, modelSpendUsd: 0,
};
const started = performance.now();

function locomo() {
  const bytes = readFileSync(config.dataset);
  if (hash(bytes) !== DATASET.sha256) throw new Error("Dataset digest mismatch; use the pinned download, not a modified benchmark");
  const corpus = parseDataset(JSON.parse(bytes.toString("utf8")));
  const conversations = corpus.slice(0, config.conversations);
  const skipped: Record<string, number> = {}; const latency: Record<string, number[]> = {};
  const responseBytes: Record<string, number[]> = {}; const coverageReasons: Record<string, Record<string, number>> = {};
  const rows: { conversation: string; questionIndex: number; category: string; gold: string[]; normalizedEvidence: boolean;
    scores: Record<string, Metrics>; retrieved: Record<string, string[]> }[] = [];
  const excluded: { conversation: string; questionIndex: number; category: string; reason: string }[] = [];
  const ingestion: { conversation: string; turns: number; ms: number; payloadBytes: number; questionsConsidered: number }[] = [];
  let considered = 0; let normalized = 0;
  for (const c of conversations) {
    console.error(`LoCoMo ${c.id}: ingesting ${c.turns.length} turns`);
    let tick = 1000;
    const memory = new Memory({ path: join(out, "stores", `${c.id}.sqlite`), scope: `locomo:${c.id}`, clock: () => tick++ });
    try {
      const loaded = timed(() => ingest(memory, c)); const receipts = loaded.value;
      ingestion.push({ conversation: c.id, turns: c.turns.length, ms: loaded.ms,
        payloadBytes: [...receipts.keys()].reduce((sum, id) => sum + Buffer.byteLength(JSON.stringify(memory.get(id)!.observation.payload)), 0),
        questionsConsidered: Math.min(c.questions.length, config.questions) });
      const ids = new Set(c.turns.map(t => t.id));
      const recall = (name: string, query: RecallInput) => {
        const measured = timed(() => memory.recall(query));
        (latency[name] ??= []).push(measured.ms); (responseBytes[name] ??= []).push(measured.value.bytes);
        for (const reason of measured.value.reasons) add(coverageReasons[name] ??= {}, reason);
        return measured.value.items;
      };
      // Warm the SQLite/projection path; warm-up is excluded from reported query latencies.
      memory.recall({ search: "warmup" });
      for (const [questionIndex, q] of c.questions.slice(0, config.questions).entries()) {
        considered++;
        const evidence = evidenceFor(q, ids);
        if (evidence.skip) {
          add(skipped, evidence.skip); excluded.push({ conversation: c.id, questionIndex, category: CATEGORIES[q.category]!, reason: evidence.skip }); continue;
        }
        if (evidence.normalized) normalized++;
        const wide = dialogueIds(recall("bm25_top20", { search: q.question, limit: 20, maxNodes: 20, maxBytes: 262144 }), receipts);
        const defaults = dialogueIds(recall("memory_default", { search: q.question }), receipts);
        const linked: MemoryHit[] = recall("memory_neighbors", { search: q.question, limit: 3, depth: 1, maxBytes: 12000 });
        const retrieved: Record<string, string[]> = {
          "recency@10": c.turns.slice(-10).reverse().map(t => t.id),
          ...Object.fromEntries([1, 5, 10, 20].map(k => [`bm25@${k}`, wide.slice(0, k)])),
          memory_default: defaults,
          memory_neighbors_roots_only: dialogueIds(linked.filter(item => item.via === "match"), receipts),
          memory_neighbors: dialogueIds(linked, receipts),
        };
        rows.push({ conversation: c.id, questionIndex, category: CATEGORIES[q.category]!, gold: evidence.ids, normalizedEvidence: evidence.normalized,
          scores: Object.fromEntries(Object.entries(retrieved).map(([name, found]) => [name, score(found, evidence.ids)])), retrieved });
      }
      console.error(`LoCoMo ${c.id}: ${rows.filter(row => row.conversation === c.id).length} scored questions`);
    } finally { memory.close(); }
  }
  if (!rows.length) throw new Error("No questions scored");
  const methods = Object.keys(rows[0]!.scores);
  const summarize = (subset: typeof rows) => Object.fromEntries(methods.map(method => [method, average(subset.map(row => row.scores[method]!))]));
  const report = {
    ...provenance, suite: "locomo-evidence-retrieval", dataset: DATASET,
    protocol: {
      officialLocomoAnswerScore: false, unit: "dialogue turn, text plus provided BLIP caption", answersAndSuppliedSummariesIndexed: false,
      query: "original question, no expansion or rewrite", graph: "previous/next turn in same session, never gold-evidence links",
      scopes: "one isolated conversation per database and scope", observationClock: "synthetic admission order; original session dates retained in payload",
      bm25: "actual memory.recall top 20, 262144-byte cap, prefix scores at k=1/5/10/20",
      default: "actual memory.recall defaults: 10 roots, depth 0, 12000 bytes, 2000 candidates",
      neighbors: "3 roots plus depth-1 adjacency under 12000 bytes; roots-only ablation from the same result",
      recency: "last 10 dialogue turns, no question dependence, no latency comparison",
      aggregation: "question-macro means; also conversation-macro and category breakdowns; all methods use identical eligible questions",
      exclusions: "adversarial, missing or malformed gold; syntax-only evidence normalization is disclosed",
      evaluationScope: config.conversations === 10 && config.questions >= Math.max(...corpus.map(c => c.questions.length)) ? "full-public-corpus" : "prefix-smoke-subset",
    },
    counts: { conversations: conversations.length, turns: conversations.reduce((n, c) => n + c.turns.length, 0),
      publicQuestions: corpus.reduce((n, c) => n + c.questions.length, 0), considered, scored: rows.length, normalizedEvidence: normalized, skipped },
    metrics: summarize(rows),
    conversationMacro: Object.fromEntries(methods.map(method => [method, average(conversations.flatMap(c => {
      const selected = rows.filter(row => row.conversation === c.id); return selected.length ? [average(selected.map(row => row.scores[method]!))] : [];
    }))])),
    byCategory: Object.fromEntries([...new Set(rows.map(row => row.category))].sort().map(category => {
      const selected = rows.filter(row => row.category === category); return [category, { questions: selected.length, metrics: summarize(selected) }];
    })),
    byConversation: Object.fromEntries(conversations.map(c => {
      const selected = rows.filter(row => row.conversation === c.id); return [c.id, { questions: selected.length, metrics: selected.length ? summarize(selected) : {} }];
    })),
    queryLatencyMs: Object.fromEntries(Object.entries(latency).map(([method, times]) => [method, distribution(times)])),
    responseBytes: Object.fromEntries(Object.entries(responseBytes).map(([method, counts]) => [method, distribution(counts)])), coverageReasons,
    ingestion, databaseBytesAfterClose: storeBytes(),
  };
  writeFileSync(join(out, "questions.json"), JSON.stringify({ rows, excluded }, null, 2));
  return report;
}

function systems() {
  const measurements = [];
  for (const size of [100, 1000, 5000]) {
    console.error(`Systems: ${size} observations`);
    let tick = 1000;
    const memory = new Memory({ path: join(out, "stores", `size-${size}.sqlite`), scope: "scale", clock: () => tick++ });
    const writeMs: number[] = []; const reads: Record<string, { ms: number[]; hits: number; capped: number }> = {};
    try {
      for (let i = 0; i < size; i++) {
        const measured = timed(() => memory.remember({ subject: `issue/${i}`, title: `Subsystem ${i % 17}`, type: "issue",
          payload: { ticket: `ticket_${i}`, number: i, text: "Synthetic storage and identifier-lookup workload; not a reasoning benchmark." } },
        { key: `write-${i}`, producer: { kind: "tool", reference: "synthetic-benchmark" } }));
        writeMs.push(measured.ms);
      }
      memory.recall({ search: "warmup" });
      for (let n = 0; n < 30; n++) {
        const target = Math.floor(n * (size - 1) / 29);
        for (const [name, maxCandidates] of [["default_candidates", 2000], ["full_candidates", 10000]] as const) {
          const result = timed(() => memory.recall({ search: `ticket_${target}`, maxCandidates }));
          const group = reads[name] ??= { ms: [], hits: 0, capped: 0 }; group.ms.push(result.ms);
          group.hits += Number(result.value.items.some(item => item.observation.subject === `issue/${target}`));
          group.capped += Number(result.value.reasons.includes("candidate_budget"));
        }
      }
      measurements.push({ observations: size, writeLatencyMs: distribution(writeMs), queries: Object.fromEntries(Object.entries(reads).map(([name, data]) =>
        [name, { latencyMs: distribution(data.ms), hitRate: data.hits / data.ms.length, candidateCappedQueries: data.capped }])) });
    } finally { memory.close(); }
  }
  return { ...provenance, suite: "synthetic-systems", protocol: "30 evenly spaced identifier lookups per size; warm reads; sequential FULL-synchronous durable writes; no semantic-quality claim",
    measurements, databaseBytesAfterClose: storeBytes() };
}

const report = { ...(config.suite === "locomo" ? locomo() : systems()), elapsedSeconds: (performance.now() - started) / 1000,
  peakRssKiB: process.resourceUsage().maxRSS };
writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2) + "\n");
if (cell) { mkdirSync("outputs", { recursive: true }); writeFileSync("outputs/result.json", JSON.stringify(report)); }
console.log(JSON.stringify({ report: join(out, "report.json"), suite: report.suite, elapsedSeconds: report.elapsedSeconds }));
