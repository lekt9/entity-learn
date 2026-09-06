import { Effect, Layer } from "effect";
import { createHash } from "node:crypto";
import { getQuickJS, type QuickJSDeferredPromise } from "quickjs-emscripten";
import { Sandbox, type Ambient, type Bindings, type SandboxResult } from "tardie/code/sandbox";

/** A separate WASM JS realm: no process, imports, filesystem, network, or host objects. */
export async function executeIsolated(code: string, bindings: Bindings, ambient: Ambient = { at: 0, seed: "fixture" },
  signal?: AbortSignal, timeoutMs = 5000): Promise<SandboxResult> {
  const engine = await getQuickJS();
  const runtime = engine.newRuntime();
  runtime.setMemoryLimit(64 * 1024 * 1024);
  runtime.setMaxStackSize(512 * 1024);
  const deadline = Date.now() + timeoutMs;
  runtime.setInterruptHandler(() => signal?.aborted === true || Date.now() >= deadline);
  const vm = runtime.newContext();
  const deferred = new Set<QuickJSDeferredPromise>();
  const methods = new Map<string, (args: unknown) => Promise<unknown>>();
  let live = true, calls = 0, active = 0;
  const setup: string[] = [];
  const seed = Number.parseInt(createHash("sha256").update(ambient.seed).digest("hex").slice(0, 8), 16);
  setup.push(`{
    const OriginalDate = Date;
    globalThis.Date = class extends OriginalDate {
      constructor(...args) { if(args.length) super(...args); else super(${ambient.at}); }
      static now() { return ${ambient.at}; }
    };
    let state = ${seed};
    Math.random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
  }`);
  for (const [name, value] of Object.entries(bindings)) {
    if (value && typeof value === "object" && Object.values(value).some(v => typeof v === "function")) {
      setup.push(`globalThis[${JSON.stringify(name)}] = Object.create(null);`);
      for (const [method, fn] of Object.entries(value)) {
        if (typeof fn !== "function") throw new Error("Mixed value/function package binding");
        const id = `${name}.${method}`;
        methods.set(id, fn as (args: unknown) => Promise<unknown>);
        setup.push(`globalThis[${JSON.stringify(name)}][${JSON.stringify(method)}] = async (args) =>
          JSON.parse(await __call(${JSON.stringify(id)}, JSON.stringify(args ?? null)));`);
      }
    } else {
      setup.push(`globalThis[${JSON.stringify(name)}] = JSON.parse(${JSON.stringify(JSON.stringify(value ?? null))});`);
    }
  }
  const bridge = vm.newFunction("call", (idHandle, jsonHandle) => {
    const id = vm.getString(idHandle), json = vm.getString(jsonHandle);
    const method = methods.get(id);
    if (!live || !method || ++calls > 64 || Buffer.byteLength(json) > 128 * 1024) throw new Error("Sandbox call boundary refused");
    const args: unknown = JSON.parse(json);
    const promise = vm.newPromise();
    deferred.add(promise); active++;
    void Promise.resolve().then(() => live ? method(args) : null).then(result => {
      if (!live) return;
      const text = JSON.stringify(result ?? null);
      if (Buffer.byteLength(text) > 1024 * 1024) throw new Error("Package response exceeds sandbox boundary");
      const handle = vm.newString(text);
      promise.resolve(handle); handle.dispose();
    }).catch(() => {
      if (live) { const error = vm.newString("Package call failed"); promise.reject(error); error.dispose(); }
    }).finally(() => { active--; });
    return promise.handle;
  });
  vm.setProp(vm.global, "__call", bridge); bridge.dispose();
  let resultHandle;
  try {
    if (Buffer.byteLength(code) > 64 * 1024) throw new Error("Sandbox code limit");
    // Serialization and console formatting happen inside the bounded realm, not on host objects.
    const boot = vm.evalCode(setup.join("\n") + `
      globalThis.__logs = []; let __logBytes = 0;
      const log = (...args) => {
        const text = args.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ');
        if (__logBytes < 8192) { __logs.push(text.slice(0, 8192 - __logBytes)); __logBytes += text.length; }
      };
      globalThis.console = {log, info:log, warn:log, error:log, debug:log};
    `);
    vm.unwrapResult(boot).dispose();
    resultHandle = vm.unwrapResult(vm.evalCode(`(async () => {\n${code}\n})().then(
      result => JSON.stringify({result: result ?? null, logs: __logs}),
      error => JSON.stringify({error: String(error), logs: __logs})
    )`));
    for (;;) {
      if (signal?.aborted || Date.now() >= deadline) throw new Error("Sandbox deadline exceeded");
      const jobs = runtime.executePendingJobs();
      if (jobs.error) { jobs.error.dispose(); throw new Error("Sandbox execution interrupted"); }
      const state = vm.getPromiseState(resultHandle);
      if (state.type !== "pending") {
        // Do not silently drop a fire-and-forget call or snapshot ahead of its commit.
        // Drain already-issued package calls before this code execution can settle.
        if (active > 0) {
          if (state.type === "fulfilled") state.value.dispose(); else state.error.dispose();
        } else {
          const handle = vm.unwrapResult(state);
          try {
            const text = vm.getString(handle);
            if (Buffer.byteLength(text) > 64 * 1024) throw new Error("Sandbox output limit exceeded");
            return JSON.parse(text) as SandboxResult;
          } finally { handle.dispose(); }
        }
      }
      await new Promise(resolve => setTimeout(resolve, 1));
    }
  } catch (error) {
    return { error: error instanceof Error ? error.message.slice(0, 4096) : "Sandbox failed" };
  } finally {
    live = false;
    resultHandle?.dispose();
    for (const promise of deferred) promise.dispose();
    vm.dispose(); runtime.dispose();
  }
}

export const isolatedSandbox = Layer.succeed(Sandbox, {
  run: (code, bindings, ambient) => Effect.tryPromise({
    try: signal => executeIsolated(code, bindings, ambient, signal),
    catch: () => ({ error: "Sandbox initialization failed" }),
  }).pipe(Effect.catch(error => Effect.succeed(error))),
});
