import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { execFileSync } from "node:child_process";
import { cpus, freemem, loadavg, platform } from "node:os";
import { checkedConfig, modelLayer, requestBounds, sha256, SpendLedger } from "./model.ts";
import { gradingProfile } from "./grading.ts";
import { INGESTION_PROFILE, runCase, type AgentCase, type CaseResult } from "./loop.ts";

export function aggregate(cases: Pick<AgentCase, "id" | "category" | "abstention">[], results: CaseResult[]) {
  const byId = new Map(results.map(result => [result.id, result]));
  const summarize = (selected: typeof cases) => Object.fromEntries(["memory", "memory-only", "no-memory"].map(arm => {
    const entries = selected.map(c => byId.get(c.id)?.arms[arm]);
    const graded = entries.filter(e => e?.correct !== null && e?.correct !== undefined);
    const correct = graded.filter(e => e!.correct).length;
    return [arm, { selected: selected.length, answered: entries.filter(e => e?.turn?.completed).length,
      graded: graded.length, correct, accuracyOverGraded: graded.length ? correct / graded.length : null,
      conservativeCorrectOverSelected: selected.length ? correct / selected.length : null,
      invalidFormats: entries.filter(e => e?.invalidFormat).length }];
  }));
  const pairs = results.filter(r => r.arms.memory?.correct != null && r.arms["no-memory"]?.correct != null);
  const times = (values: number[]) => {
    const ordered = [...values].sort((a, b) => a - b);
    const percentile = (p: number) => ordered.length ? ordered[Math.ceil(p * ordered.length) - 1] : null;
    return { n: values.length, totalMs: values.reduce((a, b) => a + b, 0), p50Ms: percentile(0.5), p95Ms: percentile(0.95) };
  };
  return { overall: summarize(cases),
    attemptTiming: { caseWall: times(results.map(r => r.elapsedMs)), ingestion: times(results.flatMap(r => r.ingestion.map(t => t.elapsedMs))),
      answers: Object.fromEntries(["memory", "memory-only", "no-memory"].map(arm => [arm, times(results.flatMap(r => r.arms[arm]?.turn ? [r.arms[arm]!.turn!.elapsedMs] : []))])),
      judges: times(results.flatMap(r => Object.values(r.arms).flatMap(a => a.grade ? [a.grade.elapsedMs] : []))) },
    databaseBytes: results.reduce((sum, r) => sum + Object.values(r.storageBytes).reduce((a, b) => a + b, 0), 0), byCategory: Object.fromEntries([...new Set(cases.map(c => c.category))].sort()
    .map(category => [category, summarize(cases.filter(c => c.category === category))])),
    abstention: summarize(cases.filter(c => c.abstention)),
    ingestionCompleted: results.filter(r => r.ingestionComplete).length,
    paired: { graded: pairs.length, memoryWins: pairs.filter(r => r.arms.memory!.correct && !r.arms["no-memory"]!.correct).length,
      memoryLosses: pairs.filter(r => !r.arms.memory!.correct && r.arms["no-memory"]!.correct).length } };
}

async function main() {
  const { values } = parseArgs({ args: process.argv.slice(2), options: {
    plan: { type: "string" }, config: { type: "string" }, out: { type: "string" },
    minutes: { type: "string", default: "60" }, execute: { type: "boolean", default: false }, help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("bun benchmarks/agent/run.ts --plan PLAN_DIRECTORY --config CONFIG.json [--out FRESH_DIRECTORY --execute] [--minutes 60]\nDefault is an offline cost/plan check. --execute authorizes configured model calls up to maxUsd. No resume or overwrite."); return;
  }
  if (!values.plan || !values.config) throw new Error("--plan and --config are required; use --help");
  const planDir = resolve(values.plan), config = checkedConfig(JSON.parse(readFileSync(values.config, "utf8")));
  const manifest = JSON.parse(readFileSync(join(planDir, "plan.json"), "utf8"));
  const raw = readFileSync(join(planDir, "inputs.json"), "utf8");
  if (manifest.protocol !== "tardigrade-personal-memory/v1" || manifest.inputSha256 !== sha256(raw) || !["longmemeval-s", "personamem-v2-text-32k"].includes(manifest.dataset)) throw new Error("Unsupported or changed input plan");
  if (manifest.preparerSha256 !== sha256(readFileSync("benchmarks/agent/datasets.py"))) throw new Error("Data preparer changed; prepare a fresh plan rather than silently mixing protocols");
  const cases = JSON.parse(raw) as AgentCase[];
  if (!cases.length || cases.length !== manifest.selected.length || cases.some((c, i) => c.id !== manifest.selected[i].id || !Array.isArray(c.chunks) || !c.chunks.length)) throw new Error("Invalid selected cases");
  const grading = gradingProfile(config, manifest.dataset);
  const minutes = Number(values.minutes);
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 1440) throw new Error("Invalid --minutes");
  const costPerCall = (c: typeof config.reader) => (c.maxInputTokens * c.promptUsdPerMillion + c.maxOutputTokens * c.completionUsdPerMillion) / 1e6;
  const chunks = cases.reduce((n, c) => n + c.chunks.length, 0);
  const preview = { dataset: manifest.dataset, split: manifest.split, cases: cases.length, ingestionChunks: chunks,
    inputSha256: manifest.inputSha256, config, grading, ingestionProfile: INGESTION_PROFILE, requestBounds: requestBounds(config), minutes, modelsCalled: 0,
    worstCaseReservationUsd: (chunks + cases.length * 3) * config.reader.maxCallsPerTurn * costPerCall(config.reader) +
      (manifest.dataset === "longmemeval-s" ? cases.length * 3 * costPerCall(config.judge!) : 0),
    warning: "Upper bound, not an expected bill. Budget-limited runs remain partial. Provider pricing/usage must be accurate; enforce a provider-side cap too." };
  console.log(JSON.stringify(preview, null, 2));
  if (!values.execute) return;
  for (const c of [config.reader, ...(manifest.dataset === "longmemeval-s" ? [config.judge!] : [])]) {
    if (!process.env[c.apiKeyEnv]) throw new Error(`Missing environment variable ${c.apiKeyEnv}`);
  }
  if (!values.out || existsSync(values.out)) throw new Error("--execute requires a fresh --out directory");
  const out = resolve(values.out); mkdirSync(out, { recursive: true, mode: 0o700 });
  const ledger = new SpendLedger(config.maxUsd, join(out, "spend.json")); ledger.save();
  const results: CaseResult[] = [];
  const startedAt = new Date().toISOString();
  const sourceFiles = ["package.json", "package-lock.json", ...["lib", "benchmarks/agent"].flatMap(dir =>
    readdirSync(dir).filter(name => /\.(ts|py)$/.test(name)).map(name => join(dir, name)))];
  const provenance = { startedAt, git: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    sources: Object.fromEntries(sourceFiles.map(path => [path, sha256(readFileSync(path))])),
    bun: Bun.version, node: process.version, platform: platform(), cpu: cpus()[0]?.model,
    initialLoad: loadavg(), initialFreeBytes: freemem(), outputDevice: statSync(out).dev };
  writeFileSync(join(out, "plan.json"), JSON.stringify({ ...preview, sourcePlan: manifest, provenance }, null, 2));
  const save = () => writeFileSync(join(out, "report.json"), JSON.stringify({ protocol: manifest.protocol, dataset: manifest.dataset,
    startedAt, updatedAt: new Date().toISOString(), grading, stopped: ledger.stopped, accountedUsd: ledger.accountedUsd,
    complete: results.length === cases.length && results.every(r => r.ingestionComplete && ["memory", "memory-only", "no-memory"].every(arm => r.arms[arm]?.correct != null)),
    planSha256: sha256(readFileSync(join(out, "plan.json"))),
    physicalModelRequests: ledger.requests.length, requestsWithUnknownUsage: ledger.requests.filter(r => r.state === "reserved").length,
    ...aggregate(cases, results) }, null, 2));
  save();
  const stop = (reason: string) => { ledger.stop(reason); save(); };
  const interrupt = () => stop("signal");
  process.once("SIGINT", interrupt); process.once("SIGTERM", interrupt);
  const timer = setTimeout(() => stop("wall_time"), minutes * 60000);
  try {
    for (const item of cases) {
      if (ledger.stopped) break;
      const caseId = sha256(item.id).slice(0, 24);
      const result = await runCase(item, manifest.dataset, join(out, caseId), (lane, judge) =>
        modelLayer(judge ? config.judge! : config.reader, ledger, `${caseId}/${lane}`, undefined, requestBounds(config)));
      results.push(result);
      if (result.error) ledger.stop(result.error);
      save();
      // Official LongMemEval hypothesis shape. References stay outside actor packages.
      for (const [arm, entry] of Object.entries(result.arms)) if (entry.turn?.completed) {
        writeFileSync(join(out, `${arm}-hypotheses.jsonl`), JSON.stringify({ question_id: item.id, hypothesis: entry.turn.answer }) + "\n", { flag: "a" });
      }
      console.log(JSON.stringify({ case: caseId, ingestionComplete: result.ingestionComplete, accountedUsd: ledger.accountedUsd }));
    }
  } catch {
    stop("harness_error"); process.exitCode = 1;
    console.error("Harness stopped. Inspect retained case checkpoints and Tardigrade traces; no automatic retry.");
  } finally {
    clearTimeout(timer); process.removeListener("SIGINT", interrupt); process.removeListener("SIGTERM", interrupt);
    save(); ledger.save();
    if (ledger.stopped || results.length !== cases.length || results.some(r => !r.ingestionComplete || ["memory", "memory-only", "no-memory"].some(arm => r.arms[arm]?.correct == null))) process.exitCode = 1;
    console.log(`Saved ${join(out, "report.json")}`);
  }
}
if (import.meta.main) await main();
