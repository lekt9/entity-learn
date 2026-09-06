import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { executeIsolated } from "../benchmarks/agent/sandbox.ts";
import { checkedConfig, modelLayer, requestBounds, SpendLedger, type ReaderConfig } from "../benchmarks/agent/model.ts";
import { runCase, runTurn, type AgentCase } from "../benchmarks/agent/loop.ts";
import { aggregate } from "../benchmarks/agent/run.ts";
import { choiceLabel, gradingProfile, judgeLabel, judgePrompt } from "../benchmarks/agent/grading.ts";
import { Memory } from "../lib/memory.js";
import { SseFrames, wireStats } from "../benchmarks/agent/stream.ts";

const dirs: string[] = [];
const temporary = () => { const dir = mkdtempSync(join(tmpdir(), "memory-agent-bench-")); dirs.push(dir); return dir; };
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
const config: ReaderConfig = { baseUrl: "https://fixture.invalid/v1", model: "fixture-model", apiKeyEnv: "ENTITY_MEMORY_TEST_KEY",
  promptUsdPerMillion: 1, completionUsdPerMillion: 2, maxInputTokens: 262144, maxOutputTokens: 1024, maxCallsPerTurn: 4, temperature: 0 };

test("isolated code has only JSON package calls, no host process/network/import access", async () => {
  const result = await executeIsolated(`return {value: await memory.get({id:1}), process:typeof process, bun:typeof Bun, fetch:typeof fetch,
    escape: await memory.get.constructor('return typeof process')()}`, { memory: { get: async (args: unknown) => ({ args }) } });
  expect(result).toMatchObject({ result: { value: { args: { id: 1 } }, process: "undefined", bun: "undefined", fetch: "undefined", escape: "undefined" } });
  expect((await executeIsolated(`return await import('node:fs')`, {})).error).toBeDefined();
  let writes = 0;
  expect(await executeIsolated(`memory.write({}); return 'done'`, { memory: { write: async () => {
    await new Promise(resolve => setTimeout(resolve, 5)); writes++; return null;
  } } })).toMatchObject({ result: "done" });
  expect(writes).toBe(1);
});

test("sandbox clock/random are replay-stable and CPU/promise loops are bounded", async () => {
  const code = "return [Date.now(),new Date().getTime(),Math.random(),Math.random()]";
  expect(await executeIsolated(code, {}, { at: 123, seed: "same" })).toEqual(await executeIsolated(code, {}, { at: 123, seed: "same" }));
  expect((await executeIsolated("while(true) {}", {}, undefined, undefined, 30)).error).toBeDefined();
  expect((await executeIsolated("return await new Promise(()=>{})", {}, undefined, undefined, 30)).error).toBeDefined();
  expect((await executeIsolated("return 'x'.repeat(100000)", {})).error).toContain("output limit");
}, 10000);

test("spend is reserved before requests, unknown usage stays charged, and cap stops further admission", () => {
  const ledger = new SpendLedger(0.3, join(temporary(), "spend.json"));
  const first = ledger.reserve(config, "turn", "{}");
  expect(ledger.accountedUsd).toBeGreaterThan(0.26);
  ledger.settle(first, config, undefined);
  ledger.settle(first, config, { promptTokens: 0, completionTokens: 0, costUsd: 0 });
  expect(ledger.accountedUsd).toBeGreaterThan(0.26);
  expect(() => ledger.reserve(config, "turn", "{}")).toThrow("Spend cap");
  const saved = JSON.parse(readFileSync(ledger.path, "utf8"));
  expect(saved.requests).toHaveLength(1); expect(saved.stopped).toBe("spend_cap");
});

test("usage reconciliation is conservative and price/token-bound violations stop the run", () => {
  const ledger = new SpendLedger(5, join(temporary(), "spend.json"));
  const first = ledger.reserve(config, "turn", "{}");
  ledger.settle(first, config, { promptTokens: 100, completionTokens: 10, costUsd: 0 });
  expect(ledger.accountedUsd).toBeCloseTo(0.00012);
  const second = ledger.reserve(config, "turn", "{}");
  ledger.settle(second, config, { promptTokens: 999999, completionTokens: 1 });
  expect(ledger.stopped).toBe("provider_usage_exceeded_reservation");
  expect(() => ledger.reserve(config, "turn", "{}")).toThrow();
  const billOnly = new SpendLedger(5, join(temporary(), "spend.json"));
  const reservation = billOnly.reserve(config, "turn", "{}");
  billOnly.settle(reservation, config, { promptTokens: 0, completionTokens: 0, costUsd: 1.25 });
  expect(billOnly.stopped).toBe("provider_usage_exceeded_reservation");
  expect(billOnly.accountedUsd).toBe(1.25);
});

test("configuration forbids inline keys, credential URLs and unspecified pricing", () => {
  expect(checkedConfig({ maxUsd: 1, reader: config }).reader.model).toBe("fixture-model");
  for (const bad of [{ ...config, apiKey: "secret" }, { ...config, baseUrl: "https://user:pass@example.com/v1" },
    { ...config, completionUsdPerMillion: 0 }, { ...config, maxCallsPerTurn: Infinity }]) {
    expect(() => checkedConfig({ maxUsd: 1, reader: bad })).toThrow();
  }
});

test("reasoning judges require an explicit custom profile and retain bounded grading", () => {
  const reference = checkedConfig(JSON.parse(readFileSync("benchmarks/agent/config.example.json", "utf8")));
  const custom = checkedConfig(JSON.parse(readFileSync("benchmarks/agent/config.codegraff.example.json", "utf8")));
  expect(gradingProfile(reference, "longmemeval-s")).toMatchObject({ profile: "reference", referenceSettings: true, maxOutputTokens: 10 });
  expect(gradingProfile(custom, "longmemeval-s")).toMatchObject({ profile: "custom", referenceSettings: false, model: "glm-5.3-flash", maxOutputTokens: 8192 });
  expect(gradingProfile(custom, "personamem-v2-text-32k")).toEqual({ method: "deterministic-mcq", model: null });
  expect(() => gradingProfile({ ...custom, judgeProfile: "reference" }, "longmemeval-s")).toThrow("explicitly choose");
  expect(() => gradingProfile({ ...reference, judge: { ...reference.judge!, maxOutputTokens: 8192 } }, "longmemeval-s")).toThrow("explicitly choose");
  expect(() => checkedConfig({ maxUsd: 1, reader: config, judgeProfile: "automatic" })).toThrow("Unknown judge profile");
  for (const judge of [undefined, { ...custom.judge!, maxCallsPerTurn: 2 }, { ...custom.judge!, temperature: 1 }, { ...custom.judge!, maxOutputTokens: 9 }]) {
    expect(() => gradingProfile({ ...custom, judge }, "longmemeval-s")).toThrow("LongMemEval requires");
  }
  expect(() => gradingProfile(custom, "unknown")).toThrow("Unsupported");
  const ledger = new SpendLedger(1, join(temporary(), "spend.json"));
  const reserved = ledger.reserve(custom.judge!, "reasoning-judge", "{}");
  expect(reserved.ceilingUsd).toBeCloseTo((32768 * 0.075 + 8192 * 0.25) / 1e6);
});

test("request deadlines are explicit bounded configuration, not an unbounded timeout removal", () => {
  expect(requestBounds(checkedConfig({ maxUsd: 1, reader: config })).totalMs).toBe(90000);
  expect(requestBounds(checkedConfig({ maxUsd: 1, reader: config, requestTimeoutMs: 300000 }))).toMatchObject({ totalMs: 300000, idleMs: 30000, firstChunkMs: 30000 });
  for (const ms of [0, 29999, 600001, Infinity, "300000"]) expect(() => checkedConfig({ maxUsd: 1, reader: config, requestTimeoutMs: ms })).toThrow();
});

test("SSE terminal framing preserves split UTF-8, line endings and final usage, without retaining content", () => {
  for (const newline of ["\n", "\r\n", "\r"]) {
    const stats = wireStats();
    const event = { choices: [{ delta: { content: "漢字-secret", reasoning_content: "private-thought", tool_calls: [{ function: { arguments: "private-code" } }] }, finish_reason: "secret-marker" }] };
    const frames = ["\uFEFF: heartbeat", `data: ${JSON.stringify(event)}`, 'data: {"usage":{"prompt_tokens":3,"completion_tokens":5}}', 'data: [DONE]'];
    const expected = frames.map(f => f + newline + newline).join("");
    const bytes = new TextEncoder().encode(expected + 'data: {"ignored":true}' + newline + newline);
    const parser = new SseFrames(stats, 100, () => 107); let output = "", terminals = 0;
    for (const byte of bytes) parser.push(new Uint8Array([byte]), (text, done) => { output += text; if (done) terminals++; });
    parser.finish((text, done) => { output += text; if (done) terminals++; });
    expect(output).toBe(expected); expect(terminals).toBe(1);
    expect(stats).toMatchObject({ events: 3, doneSeen: true, usageSeen: true, firstEventMs: 7,
      contentChars: 9, reasoningChars: 15, toolArgumentChars: 12, finishReasons: ["other"] });
    expect(JSON.stringify(stats)).not.toMatch(/secret-marker|private-thought|private-code|漢字/);
  }
  const incomplete = wireStats(), parser = new SseFrames(incomplete, 0);
  let output = ""; parser.push(new TextEncoder().encode('data: {"choices":[]}'), text => { output += text; }); parser.finish(text => { output += text; });
  expect(output).toBe('data: {"choices":[]}'); expect(incomplete.doneSeen).toBe(false);
  expect(() => new SseFrames(wireStats(), 0, Date.now, 16).push(new TextEncoder().encode('x'.repeat(17)), () => {})).toThrow("event limit");
  expect(() => new SseFrames(wireStats(), 0).push(new Uint8Array([255]), () => {})).toThrow();
});

test("grading keeps abstention and invalid formats explicit, not substring guesses", () => {
  expect(choiceLabel("(b)")).toBe("B"); expect(choiceLabel("A or B")).toBeNull();
  expect(judgeLabel("yes.")).toBe(true); expect(judgeLabel("not yes")).toBeNull();
  expect(judgePrompt({ category: "temporal-reasoning", abstention: false, question: "Q", reference: "18 days" }, "19 days")).toContain("off-by-one");
  expect(judgePrompt({ category: "multi-session", abstention: true, question: "Q", reference: "absent" }, "unknown")).toContain("unanswerable question");
});

test("incomplete and unrun cases remain in selected denominators", () => {
  const cases = ["a", "b"].map(id => ({ id, category: "multi-session", abstention: false }));
  const summary = aggregate(cases, []);
  expect(summary.overall.memory).toMatchObject({ selected: 2, graded: 0, accuracyOverGraded: null, conservativeCorrectOverSelected: 0 });
  expect(summary.paired.graded).toBe(0);
});

test("stdlib dataset checks cover causal whitelists, profiles, MCQ labels, chronology and partitions", () => {
  expect(() => execFileSync("python3", ["-m", "unittest", "discover", "-s", "benchmarks/agent", "-p", "test_*.py"], { stdio: "pipe" })).not.toThrow();
});

function streamReply(id: string, content: string, tool = false): Response {
  const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name: "execute", arguments: JSON.stringify({ code: content }) } }] } : { role: "assistant", content };
  const chunk = (choices: unknown[], usage?: unknown) => ({ id, object: "chat.completion.chunk", created: 1, model: config.model, choices, ...(usage ? { usage } : {}) });
  const lines = [chunk([{ index: 0, delta, finish_reason: null }]),
    chunk([{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }]),
    chunk([], { prompt_tokens: 300, completion_tokens: 5, total_tokens: 305 })];
  return new Response(lines.map(line => `data: ${JSON.stringify(line)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

test("native HTTP budget gate prevents transport calls and preserves a failed turn", async () => {
  const previous = process.env.ENTITY_MEMORY_TEST_KEY;
  process.env.ENTITY_MEMORY_TEST_KEY = "FIXTURE_ONLY";
  const dir = temporary(), ledger = new SpendLedger(0.00001, join(dir, "spend.json"));
  let sent = 0;
  try {
    const result = await runTurn({ dir, lane: "budget-test", text: "A question", models: lane => modelLayer(config, ledger, lane,
      async () => { sent++; return streamReply("should-not-send", "answer"); }) });
    expect(sent).toBe(0); expect(ledger.requests).toHaveLength(0);
    expect(ledger.stopped).toBe("spend_cap"); expect(result.completed).toBe(false);
    expect(result.events.TurnFailed).toBe(1);
  } finally {
    if (previous === undefined) delete process.env.ENTITY_MEMORY_TEST_KEY; else process.env.ENTITY_MEMORY_TEST_KEY = previous;
  }
}, 10000);

test("native inference deadlines settle even when fetch or tee cancellation ignores abort", async () => {
  const previous = process.env.ENTITY_MEMORY_TEST_KEY; process.env.ENTITY_MEMORY_TEST_KEY = "FIXTURE_ONLY";
  try {
    for (const mode of ["headers", "body", "oversize"] as const) {
      const dir = temporary(), ledger = new SpendLedger(5, join(dir, "spend.json"));
      let sent = 0, aborted = false;
      const started = performance.now();
      const turn = await runTurn({ dir, lane: mode, text: "Fixture question", models: lane => modelLayer(config, ledger, lane,
        async (_url, init) => {
          sent++; init?.signal?.addEventListener("abort", () => { aborted = true; }, { once: true });
          if (mode === "headers") return new Promise<Response>(() => {});
          return new Response(new ReadableStream({
            start(controller) { if (mode === "oversize") controller.enqueue(new Uint8Array(1025)); },
            // Reproduces the native adapter waiting forever on cancellation of one tee branch.
            cancel() { return new Promise(() => {}); },
          }), { headers: { "content-type": "text/event-stream" } });
        }, { firstChunkMs: 20, idleMs: 20, totalMs: 120, maxResponseBytes: 1024 }) });
      expect(performance.now() - started).toBeLessThan(1000);
      expect(sent).toBe(1); expect(aborted).toBe(true); expect(turn.completed).toBe(false);
      expect(turn.events.TurnFailed).toBe(1);
      expect(ledger.stopped).toBe(mode === "oversize" ? "provider_response_limit" : "provider_stream_idle");
      expect(ledger.requests[0]?.state).toBe("reserved");
    }
  } finally {
    if (previous === undefined) delete process.env.ENTITY_MEMORY_TEST_KEY; else process.env.ENTITY_MEMORY_TEST_KEY = previous;
  }
}, 10000);

test("reasoning-only wire deltas keep idle alive without becoming answer text", async () => {
  const previous = process.env.ENTITY_MEMORY_TEST_KEY; process.env.ENTITY_MEMORY_TEST_KEY = "FIXTURE_ONLY";
  const dir = temporary(), ledger = new SpendLedger(5, join(dir, "spend.json"));
  const final = await streamReply("reasoning-fixture", "final answer").text();
  const reasoning = 'data: {"id":"reasoning-fixture","object":"chat.completion.chunk","created":1,"model":"fixture-model","choices":[{"index":0,"delta":{"reasoning_content":"a thought"},"finish_reason":null}]}\n\n';
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    const turn = await runTurn({ dir, lane: "reasoning", text: "Fixture question", models: lane => modelLayer(config, ledger, lane,
      async () => new Response(new ReadableStream({ start(controller) {
        let n = 0;
        timer = setInterval(() => {
          controller.enqueue(new TextEncoder().encode(++n < 8 ? reasoning : final));
          if (n === 8) { clearInterval(timer); controller.close(); }
        }, 10);
      }, cancel() { clearInterval(timer); } }), { headers: { "content-type": "text/event-stream" } }),
      { firstChunkMs: 40, idleMs: 40, totalMs: 500, maxResponseBytes: 16384 }) });
    expect(turn.completed).toBe(true); expect(turn.answer).toBe("final answer");
    expect(ledger.stopped).toBeNull(); expect(ledger.requests[0]?.state).toBe("usage_reported");
  } finally {
    clearInterval(timer);
    if (previous === undefined) delete process.env.ENTITY_MEMORY_TEST_KEY; else process.env.ENTITY_MEMORY_TEST_KEY = previous;
  }
}, 10000);

test("unexpected successful non-SSE responses fail without retaining their bodies or retrying", async () => {
  const previous = process.env.ENTITY_MEMORY_TEST_KEY; process.env.ENTITY_MEMORY_TEST_KEY = "FIXTURE_ONLY";
  const dir = temporary(), ledger = new SpendLedger(5, join(dir, "spend.json")); let calls = 0;
  try {
    const turn = await runTurn({ dir, lane: "wrong-protocol", text: "Fixture question", models: lane => modelLayer(config, ledger, lane,
      async () => { calls++; return new Response('PRIVATE_ERROR_BODY_SENTINEL', { headers: { 'content-type': 'application/json' } }); },
      { firstChunkMs: 100, idleMs: 100, totalMs: 500, maxResponseBytes: 16384 }) });
    expect(turn.completed).toBe(false); expect(calls).toBe(1); expect(ledger.stopped).toBe("provider_protocol");
    expect(ledger.requests[0]?.state).toBe("reserved");
    expect(JSON.stringify(turn)).not.toContain("PRIVATE_ERROR_BODY_SENTINEL");
    expect(readFileSync(join(dir, "wrong-protocol.trace.json"), "utf8")).not.toContain("PRIVATE_ERROR_BODY_SENTINEL");
  } finally {
    if (previous === undefined) delete process.env.ENTITY_MEMORY_TEST_KEY; else process.env.ENTITY_MEMORY_TEST_KEY = previous;
  }
}, 10000);

test("a complete SSE DONE settles native inference even if the HTTP body never closes", async () => {
  const previous = process.env.ENTITY_MEMORY_TEST_KEY; process.env.ENTITY_MEMORY_TEST_KEY = "FIXTURE_ONLY";
  const dir = temporary(), ledger = new SpendLedger(5, join(dir, "spend.json"));
  const body = await streamReply("done-open", "final answer").text();
  try {
    const turn = await runTurn({ dir, lane: "done-open", text: "Fixture question", models: lane => modelLayer(config, ledger, lane,
      async () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode(body)); },
        cancel() { return new Promise(() => {}); },
      }), { headers: { "content-type": "text/event-stream" } }),
      { firstChunkMs: 100, idleMs: 100, totalMs: 500, maxResponseBytes: 16384 }) });
    expect(turn.completed).toBe(true); expect(turn.answer).toBe("final answer"); expect(ledger.stopped).toBeNull();
    expect(ledger.requests[0]).toMatchObject({ state: "usage_reported", wire: { doneSeen: true, usageSeen: true, finishReasons: ["stop"] } });
    expect(ledger.requests[0]?.elapsedMs).toBeLessThan(500);
    expect(readFileSync(ledger.path, "utf8")).not.toContain("final answer");
  } finally {
    if (previous === undefined) delete process.env.ENTITY_MEMORY_TEST_KEY; else process.env.ENTITY_MEMORY_TEST_KEY = previous;
  }
}, 10000);

test("stopped attempts never refund uncertain usage but still account larger reported bills", () => {
  const ledger = new SpendLedger(5, join(temporary(), "spend.json"));
  const request = ledger.reserve(config, "stopped", "{}");
  ledger.stop("signal");
  ledger.settle(request, config, { promptTokens: 100, completionTokens: 10 });
  expect(request.state).toBe("reserved"); expect(ledger.accountedUsd).toBe(request.ceilingUsd);
  ledger.settle(request, config, { promptTokens: 100, completionTokens: 10, costUsd: 2 });
  expect(ledger.accountedUsd).toBe(2);
});

test("native Tardigrade HTTP/tool loop ingests, corrects, recalls in a new thread and grades without label leakage (fixture provider)", async () => {
  const previous = process.env.ENTITY_MEMORY_TEST_KEY;
  process.env.ENTITY_MEMORY_TEST_KEY = "FIXTURE_CREDENTIAL_NOT_REAL";
  const dir = temporary(), ledger = new SpendLedger(5, join(dir, "spend.json"));
  const requests: { lane: string; text: string; key: string | null }[] = [];
  const item: AgentCase = { id: "private_case_id", group: "person", category: "knowledge-update", abstention: false,
    question: "QUESTION_ONLY: Which drink do I prefer?", reference: "coffee GOLD_ONLY",
    chunks: ["tea", "coffee"].map(content => ({ session: 0, date: null, messages: [{ role: "user", content }] })) };
  const models = (lane: string, judge: boolean) => modelLayer({ ...config, ...(judge ? { maxOutputTokens: 10, maxCallsPerTurn: 1 } : {}) }, ledger, lane,
    async (_url, init) => {
      const text = String(init?.body); requests.push({ lane, text, key: new Headers(init?.headers).get("Idempotency-Key") });
      const messages = JSON.parse(text).messages as { role: string; content: string }[];
      const tools = messages.filter(m => m.role === "tool").map(m => m.content).join("\n");
      if (judge) return streamReply(`j-${lane}`, text.includes("Model Response: coffee") ? "yes" : "no");
      if (lane === "no-memory") return streamReply("no-memory", "I don't know.");
      if (tools) return streamReply(`done-${lane}`, lane.startsWith("memory") ? (tools.includes("coffee") ? "coffee" : "missing") : "stored");
      const code = lane.startsWith("ingest") ? `
        if(typeof process !== 'undefined') throw Error('UNSAFE HOST REALM');
        const evidence = await memory.refresh({source: input.source});
        const prior = await memory.recall({subject:'user/drink'});
        if (prior.items[0]) {
          const pinned = await memory.get({observation: prior.items[0].observation.id});
          const history = await memory.history({subject: 'user/drink'});
          if (pinned.observation.id !== history[0].observation.id) throw Error('Return shape mismatch');
        }
        return await memory.remember({subject:'user/drink', title:'Preferred drink', type:'preference',
          payload:input.chunk.messages[0].content, supports:evidence.observations,
          ...(prior.items[0] ? {supersedes:prior.items[0].observation.id} : {})});`
        : lane === "memory-only" ? `return await memory.recall({subject:'user/drink'});`
        : `const sources = await memory.sources({}); await memory.refresh({source:sources.at(-1).id}); return await memory.recall({subject:'user/drink'});`;
      return streamReply(`tool-${lane}`, code, true);
    });
  try {
    const result = await runCase(item, "longmemeval-s", join(dir, "case"), models);
    expect(result.ingestionComplete).toBe(true);
    expect(result.ingestion).toHaveLength(2);
    expect(result.arms.memory?.correct).toBe(true);
    expect(result.arms["memory-only"]?.correct).toBe(true);
    expect(result.arms["memory-only"]?.turn?.packageCalls["memory.refresh"]).toBeUndefined();
    expect(result.arms["no-memory"]?.correct).toBe(false);
    expect(result.arms.memory?.turn?.packageCalls["memory.recall"]).toBe(1);
    const original = new Memory({ path: join(dir, "case/memory.sqlite"), scope: "benchmark" });
    const clone = new Memory({ path: join(dir, "case/question-memory.sqlite"), scope: "benchmark" });
    try {
      expect(original.history("user/drink")).toHaveLength(2);
      expect(original.recall({ subject: "user/drink" }).items[0]?.observation.payload).toBe("coffee");
      expect(clone.recall({}).sourceVersion).toBeGreaterThan(original.recall({}).sourceVersion);
    } finally { original.close(); clone.close(); }
    const storeDb = new Database(join(dir, "case/memory.sqlite"), { readonly: true });
    const threadDb = new Database(join(dir, "case/thread-memory.sqlite"), { readonly: true });
    try {
      const tables = storeDb.query("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[];
      expect(tables.map(t => t.name)).not.toContain("events");
      expect(tables.map(t => t.name)).not.toContain("workspace");
      expect(tables.map(t => t.name)).toContain("journal");
      expect(threadDb.query("SELECT COUNT(*) AS n FROM events").get()).toMatchObject({ n: expect.any(Number) });
    } finally { storeDb.close(true); threadDb.close(true); }
    for (const request of requests) {
      expect(request.text).not.toContain("FIXTURE_CREDENTIAL_NOT_REAL");
      if (request.lane.startsWith("ingest")) expect(request.text).not.toMatch(/QUESTION_ONLY|GOLD_ONLY|private_case_id/);
      if (!request.lane.startsWith("judge")) expect(request.text).not.toContain("GOLD_ONLY");
    }
    expect(ledger.requests.every(r => r.state === "usage_reported")).toBe(true);
    expect(requests.every(r => r.key !== null)).toBe(true);
    expect(new Set(requests.map(r => r.key)).size).toBe(requests.length);
  } finally {
    if (previous === undefined) delete process.env.ENTITY_MEMORY_TEST_KEY; else process.env.ENTITY_MEMORY_TEST_KEY = previous;
  }
}, 30000);
