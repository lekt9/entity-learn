import { Effect, Layer } from "effect";
import { Infer, type Usage } from "tardie";
import { infer, type ModelConfig } from "tardie/model";
import { closeSync, fsyncSync, openSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { SseFrames, wireStats, type WireStats } from "./stream.ts";

export interface ReaderConfig {
  baseUrl: string; model: string; apiKeyEnv: string;
  promptUsdPerMillion: number; completionUsdPerMillion: number;
  maxInputTokens: number; maxOutputTokens: number; maxCallsPerTurn: number; temperature: number;
}
export interface RunConfig { maxUsd: number; reader: ReaderConfig; judge?: ReaderConfig; judgeProfile?: "reference" | "custom"; requestTimeoutMs?: number }
export const sha256 = (text: string | Uint8Array) => createHash("sha256").update(text).digest("hex");
export const REQUEST_BOUNDS = { firstChunkMs: 30000, idleMs: 30000, totalMs: 90000, maxResponseBytes: 32 * 1024 * 1024 } as const;
type RequestBounds = { [K in keyof typeof REQUEST_BOUNDS]: number };
export const requestBounds = (config: RunConfig): RequestBounds => ({ ...REQUEST_BOUNDS, totalMs: config.requestTimeoutMs ?? REQUEST_BOUNDS.totalMs });

export function checkedConfig(value: unknown): RunConfig {
  const object = (v: unknown, keys: string[]) => {
    if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).some(k => !keys.includes(k))) throw new Error("Invalid configuration fields; keys belong in environment variables");
    return v as Record<string, unknown>;
  };
  const number = (v: unknown, min: number, max: number, integer = false) => {
    if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max || (integer && !Number.isInteger(v))) throw new Error("Invalid numeric configuration");
    return v;
  };
  const reader = (v: unknown): ReaderConfig => {
    const x = object(v, ["baseUrl", "model", "apiKeyEnv", "promptUsdPerMillion", "completionUsdPerMillion", "maxInputTokens", "maxOutputTokens", "maxCallsPerTurn", "temperature"]);
    if (typeof x.baseUrl !== "string" || typeof x.model !== "string" || !x.model || typeof x.apiKeyEnv !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(x.apiKeyEnv)) throw new Error("Model, endpoint and API-key environment variable name are required");
    const url = new URL(x.baseUrl);
    if (url.username || url.password || url.search || url.hash || (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) throw new Error("Use HTTPS or explicit loopback without URL credentials/query parameters");
    return { baseUrl: x.baseUrl.replace(/\/$/, ""), model: x.model, apiKeyEnv: x.apiKeyEnv,
      promptUsdPerMillion: number(x.promptUsdPerMillion, 0.000001, 10000),
      completionUsdPerMillion: number(x.completionUsdPerMillion, 0.000001, 10000),
      maxInputTokens: number(x.maxInputTokens, 8192, 2_000_000, true),
      maxOutputTokens: number(x.maxOutputTokens, 1, 32768, true),
      maxCallsPerTurn: number(x.maxCallsPerTurn, 1, 32, true), temperature: number(x.temperature, 0, 2) };
  };
  const x = object(value, ["maxUsd", "reader", "judge", "judgeProfile", "requestTimeoutMs"]);
  if (x.judgeProfile !== undefined && x.judgeProfile !== "reference" && x.judgeProfile !== "custom") throw new Error("Unknown judge profile");
  return { maxUsd: number(x.maxUsd, 0.000001, 10000), reader: reader(x.reader),
    judgeProfile: x.judgeProfile ?? "reference", ...(x.judge ? { judge: reader(x.judge) } : {}),
    ...(x.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: number(x.requestTimeoutMs, 30000, 600000, true) }) };
}

interface Reservation {
  lane: string; requestSha256: string; requestBytes: number; ceilingUsd: number; accountedUsd: number;
  state: "reserved" | "usage_reported"; usage?: Usage;
  startedAt: string; elapsedMs?: number; outcome?: string; wire: WireStats;
}
/** Conservative reservation before EVERY physical HTTP request. Unknown usage keeps its whole reservation. */
export class SpendLedger {
  readonly requests: Reservation[] = [];
  stopped: string | null = null;
  readonly controller = new AbortController();
  stop(reason: string) { this.stopped ??= reason; this.controller.abort(); this.save(); }
  constructor(readonly maxUsd: number, readonly path: string) {}
  get accountedUsd() { return this.requests.reduce((n, r) => n + r.accountedUsd, 0); }
  save() {
    const temp = `${this.path}.tmp`, fd = openSync(temp, "w", 0o600);
    try { writeFileSync(fd, JSON.stringify({ maxUsd: this.maxUsd, accountedUsd: this.accountedUsd, stopped: this.stopped, requests: this.requests }, null, 2)); fsyncSync(fd); }
    finally { closeSync(fd); }
    renameSync(temp, this.path);
  }
  reserve(config: ReaderConfig, lane: string, body: string): Reservation {
    if (this.stopped) throw new Error(this.stopped);
    // UTF-8 bytes plus a deliberately conservative framing allowance, NOT a tokenizer estimate.
    if (Buffer.byteLength(body) + 8192 > config.maxInputTokens) throw new Error("Input reservation bound exceeded; refusing rather than truncating history");
    const ceilingUsd = (config.maxInputTokens * config.promptUsdPerMillion + config.maxOutputTokens * config.completionUsdPerMillion) / 1_000_000;
    if (this.accountedUsd + ceilingUsd > this.maxUsd) {
      this.stopped = "spend_cap"; this.save(); throw new Error("Spend cap reached before provider call");
    }
    const reservation: Reservation = { lane, requestSha256: sha256(body), requestBytes: Buffer.byteLength(body), ceilingUsd, accountedUsd: ceilingUsd, state: "reserved",
      startedAt: new Date().toISOString(), wire: wireStats() };
    this.requests.push(reservation); this.save(); return reservation;
  }
  finish(reservation: Reservation, elapsedMs: number, outcome: string) {
    reservation.elapsedMs = elapsedMs; reservation.outcome = this.stopped ?? outcome; this.save();
  }
  settle(reservation: Reservation, config: ReaderConfig, usage?: Usage) {
    if (!usage) return; // Network errors and missing usage are not free.
    if (![usage.promptTokens, usage.completionTokens, usage.costUsd ?? 0].every(n => Number.isFinite(n) && n >= 0)) {
      this.stop("invalid_provider_usage"); return;
    }
    const estimate = (usage.promptTokens * config.promptUsdPerMillion + usage.completionTokens * config.completionUsdPerMillion) / 1_000_000;
    const accounted = Math.max(estimate, usage.costUsd ?? 0);
    if (accounted > reservation.ceilingUsd || usage.promptTokens > config.maxInputTokens || usage.completionTokens > config.maxOutputTokens) {
      reservation.accountedUsd = Math.max(reservation.ceilingUsd, accounted); reservation.usage = usage;
      this.stop("provider_usage_exceeded_reservation"); return;
    }
    // Some SDKs synthesize zero counters when the wire omits usage. A nonempty chat
    // request plus a generated answer must report BOTH positive counts before any refund.
    // A large reported bill above still stops the run even without token counters.
    if (this.stopped || usage.promptTokens === 0 || usage.completionTokens === 0) return;
    reservation.accountedUsd = accounted; reservation.usage = usage; reservation.state = "usage_reported";
    this.save();
  }
}

/** Native Tardigrade inference, with an HTTP budget gate—not a scripted answerer. */
export function modelLayer(config: ReaderConfig, ledger: SpendLedger, lane: string,
  transport: (url: RequestInfo | URL, init?: RequestInit) => Promise<Response> = globalThis.fetch,
  bounds: RequestBounds = REQUEST_BOUNDS) {
  if (Object.values(bounds).some(n => !Number.isSafeInteger(n) || n <= 0)) throw new Error("Invalid request bounds");
  const apiKey = process.env[config.apiKeyEnv];
  if (!apiKey) throw new Error(`Set ${config.apiKeyEnv} in the environment; do not put secrets in config files`);
  let reservation: Reservation | undefined, physicalCalls = 0, logicalCalls = 0, sentAt = 0;
  let active: AbortController | undefined, idle: ReturnType<typeof setTimeout> | undefined;
  const cleanup = () => { clearTimeout(idle); active?.abort(); };
  const watch = (ms: number) => {
    clearTimeout(idle);
    if (!ledger.stopped && !active?.signal.aborted) idle = setTimeout(() => ledger.stop("provider_stream_idle"), ms);
  };
  const native: ModelConfig = {
    baseUrl: config.baseUrl, model: config.model, apiKey, provider: "openai-compatible",
    maxOutputTokens: config.maxOutputTokens, maxTokensLadder: [config.maxOutputTokens],
    throttleRetryDelaysMs: [], retryAfterJitterMs: 0,
    // The adapter filters reasoning-only deltas. Measure idle on wire bytes below,
    // not on visible text/tool deltas; retain the independent whole-inference bound.
    stream: { firstChunkMs: bounds.totalMs, idleMs: bounds.totalMs, totalMs: bounds.totalMs },
    pricing: { promptUsdPerToken: config.promptUsdPerMillion / 1e6, completionUsdPerToken: config.completionUsdPerMillion / 1e6 },
    fetch: async (url, init) => {
      if (++physicalCalls > 1) throw new Error("Unbudgeted internal HTTP retry refused");
      if (String(url) !== `${config.baseUrl}/chat/completions` || init?.method !== "POST" || typeof init.body !== "string") throw new Error("Unsupported provider request shape");
      const body = JSON.parse(init.body) as Record<string, unknown>;
      if (body.model !== config.model || body.max_tokens !== config.maxOutputTokens) throw new Error("Provider request changed authorized model or output ceiling");
      body.temperature = config.temperature;
      const text = JSON.stringify(body);
      reservation = ledger.reserve(config, lane, text); sentAt = performance.now();
      const wire = reservation.wire;
      watch(bounds.firstChunkMs);
      const response = await transport(url, { ...init, body: text, redirect: "error",
        signal: AbortSignal.any([ledger.controller.signal, active!.signal, ...(init.signal ? [init.signal] : [])]) });
      if (ledger.stopped || active!.signal.aborted) {
        void response.body?.cancel().catch(() => undefined); throw new Error("Provider returned after cancellation");
      }
      wire.httpStatus = response.status;
      // Do not journal provider error bodies, including an unexpected 200/HTML/JSON response.
      if (!response.ok) { void response.body?.cancel().catch(() => undefined); throw new Error(`Provider HTTP ${response.status}`); }
      if (!response.body || !/^text\/event-stream(?:;|$)/i.test(response.headers.get("content-type") ?? "")) {
        void response.body?.cancel().catch(() => undefined);
        ledger.stop("provider_protocol"); throw new Error("Provider did not return an SSE body");
      }
      const frames = new SseFrames(wire, sentAt, () => performance.now()), encoder = new TextEncoder();
      const bodyStream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          wire.responseBytes += chunk.byteLength;
          if (wire.responseBytes > bounds.maxResponseBytes) {
            ledger.stop("provider_response_limit"); throw new Error("Provider response byte limit exceeded");
          }
          if (chunk.byteLength) {
            wire.firstByteMs ??= performance.now() - sentAt; wire.lastByteMs = performance.now() - sentAt;
            watch(bounds.idleMs);
          }
          try {
            frames.push(chunk, (frame, done) => {
              controller.enqueue(encoder.encode(frame));
              if (done) { clearTimeout(idle); controller.terminate(); }
            });
          } catch { ledger.stop("provider_stream_invalid"); throw new Error("Invalid or oversized SSE event"); }
        },
        flush(controller) {
          clearTimeout(idle);
          try { frames.finish(frame => controller.enqueue(encoder.encode(frame))); }
          catch { ledger.stop("provider_stream_invalid"); throw new Error("Invalid or oversized SSE event"); }
        },
      }));
      return new Response(bodyStream, { status: response.status, statusText: response.statusText, headers: response.headers });
    },
  };
  return Layer.effect(Infer, Effect.gen(function* () {
    const service = yield* Infer;
    return Infer.of({ react: (request, key) => Effect.gen(function* () {
      if (ledger.stopped || ++logicalCalls > config.maxCallsPerTurn) return { kind: "fail" as const, error: ledger.stopped ?? "model_call_budget" };
      reservation = undefined; physicalCalls = 0; active = new AbortController();
      // Tardie 0.5 can await cancellation of one tee branch forever while the
      // other branch is abandoned. Interrupt the effect, not just its fetch.
      const action = yield* service.react(request, key).pipe(Effect.timeoutOrElse({
        duration: bounds.totalMs,
        orElse: () => Effect.sync(() => {
          ledger.stop("model_request_timeout");
          return { kind: "fail" as const, error: ledger.stopped! };
        }),
      }), Effect.ensuring(Effect.sync(cleanup)));
      if (reservation) {
        ledger.settle(reservation, config, "usage" in action ? action.usage : undefined);
        ledger.finish(reservation, performance.now() - sentAt, action.kind);
      }
      if (ledger.stopped) return { kind: "fail" as const, error: ledger.stopped };
      return action;
    }) });
  })).pipe(Layer.provide(infer(native)));
}
