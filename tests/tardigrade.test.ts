import { afterEach, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actor, Self, transition } from "tardie/core/actor";
import type { Event } from "tardie/core/event";
import { createBunHost } from "tardie/bun/host";
import { actorOf, agentRuntime, codeModeFor, outputFailFast, Infer } from "tardie";
import { Memory } from "../lib/memory.js";
import { memoryPackage, tardigradeLogSource } from "../lib/tardigrade.js";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "entity-memory-tdg-")); dirs.push(dir);
  const path = join(dir, "memory.sqlite"); const open = () => new Memory({ path, scope: "project:shared" });
  return { dir, path, open, pkg: memoryPackage({ open, writable: true }) };
}
const args = { subject: "decision/master-clock", title: "Master clock", type: "decision", payload: "Take B" };

test("code-mode derivation is pure and read-only mounts do not advertise writes or refresh", () => {
  const { open, path } = fixture();
  const pkg = memoryPackage({ open }); const component = codeModeFor({ packages: [pkg] });
  expect(component.derive([]).view.tools).toHaveLength(1); expect(existsSync(path)).toBe(false);
  expect(Object.keys(pkg.methods)).toEqual(["recall", "get", "history", "sources"]);
  expect(pkg.annotations?.recall?.readOnlyHint).toBe(true);
});

test("Tardigrade call identity makes writes idempotent and retains actor/thread provenance", async () => {
  const { pkg, open } = fixture();
  const call = () => Effect.runPromise(pkg.methods.remember!(args, { callId: "call-1" }).pipe(Effect.provideService(Self, { actor: "researcher", thread: "thread-a" })));
  const first = await call(); expect(await call()).toEqual(first);
  const memory = open();
  try {
    expect(memory.history(args.subject)).toHaveLength(1);
    expect(memory.history(args.subject)[0]?.observation.producer).toMatchObject({ kind: "agent", reference: "tardigrade:researcher:thread-a:call-1" });
  } finally { memory.close(); }
});

test("model arguments cannot widen scope, spoof provenance or execute a source", async () => {
  const { pkg, open } = fixture();
  const run = (method: string, input: unknown) => Effect.runPromise(pkg.methods[method]!(input, { callId: "call" }).pipe(Effect.provideService(Self, { actor: "a", thread: "t" })));
  expect(await run("recall", { scope: "other" })).toMatchObject({ error: { code: "invalid_input" } });
  expect(await run("remember", { ...args, producer: { kind: "user" } })).toMatchObject({ error: { code: "invalid_input" } });
  const granted = memoryPackage({ open, refreshSources: ["approved-only"] });
  expect(await Effect.runPromise(granted.methods.refresh!({ source: "other" }, { callId: "r" }).pipe(Effect.provideService(Self, { actor: "a", thread: "t" }))))
    .toMatchObject({ error: { code: "forbidden" } });
});

test("real code-mode dispatch journals package calls across separate agent threads", async () => {
  const { pkg, dir, path } = fixture();
  const composed = actorOf(agentRuntime(), [codeModeFor({ packages: [pkg] }), outputFailFast]);
  const host = await createBunHost({ log: join(dir, "agent-threads.sqlite"), actorFor: () => composed, workspaceSql: false,
    keyOf: composed.keyOf,
    layersFor: lane => Layer.succeed(Infer, {
      react: request => Effect.succeed(request.trajectory.some(e => e.type === "ToolReturned")
        ? { kind: "complete" as const, output: "done" }
        : { kind: "call" as const, callId: `${lane}-execute`, name: "execute", arguments: {
          code: lane === "writer" ? `return await memory.remember(${JSON.stringify(args)})` : 'return await memory.recall({search:"Take B"})',
        } }),
    }),
  });
  try {
    await host.deliver("bun:writer", { type: "MessageReceived", id: "m1", text: "Remember our decision", at: 1000 }); await host.drive();
    await host.deliver("bun:reader", { type: "MessageReceived", id: "m2", text: "Recall our decision", at: 2000 }); await host.drive();
    for (const lane of ["writer", "reader"]) {
      const log = await host.read(lane);
      expect(log.some(e => e.type === "PackageCalled")).toBe(true);
      expect(log.some(e => e.type === "TurnCompleted")).toBe(true);
      expect(log.filter(e => e.type === "CodeSettled")).toHaveLength(1);
    }
    const result = (await host.read("reader")).find(e => e.type === "CodeSettled")!;
    expect(result.result).toMatchObject({ items: [{ observation: { payload: "Take B", subject: args.subject } }] });
    // The same real host log is also an entity source. Its reader uses only the public API.
    const logs = tardigradeLogSource({ id: "writer-log", actor: "bun", thread: "writer",
      read: async ({ thread, after, limit }) => (await host.read(thread)).map((event, index) => ({ seq: index + 1, event })).slice(after, after + limit),
      relate: row => row.event.type === "PackageCalled" ? [{ subject: args.subject, relation: "mentions" }] : [], policyVersion: "fixture-v1" });
    const memory = new Memory({ path, scope: "project:shared", adapters: { [logs.source.locator]: logs.run } });
    try {
      const registered = memory.registerSource(logs.source, "register-writer");
      memory.approveSource(registered.id, registered.revision, true, "approve-writer");
      expect((await memory.refresh(registered.id, { key: "read-writer" })).error).toBeNull();
      const graph = memory.recall({ search: "PackageCalled", kind: "episode", depth: 1 });
      expect(graph.items.some(item => item.observation.kind === "episode")).toBe(true);
      expect(graph.items.some(item => item.via === "related" && item.observation.subject === args.subject)).toBe(true);
    } finally { memory.close(); }
  } finally { await host.close(); }
}, 30000);

test("real durable host recovers a write committed before acknowledgement, then recalls from another thread", async () => {
  const { pkg, open, dir } = fixture(); let simulateCrash = true;
  const keyOf = (e: Event): string | undefined => e.type === "MemoryAnswered" ? `memory:${e.id}` : e.type === "MemoryRequested" ? `request:${e.id}` : undefined;
  // A deterministic fixture actor exercises the actual package inside Tardigrade transitions.
  // No model/network is needed to test the durable execution boundary.
  const memoryActor = actor<Self>([(events) => events.filter(e => e.type === "MemoryRequested").map(event => transition({
    key: `memory:${event.id}`, input: { id: String(event.id), method: String(event.method), args: event.args },
    act: (request) => Effect.gen(function* () {
      const result = yield* pkg.methods[request.method]!(request.args, { callId: request.id }).pipe(Effect.orDie);
      if (simulateCrash && request.method === "remember") {
        simulateCrash = false;
        return yield* Effect.die(new Error("injected crash after memory commit, before ToolReturned"));
      }
      return [{ type: "MemoryAnswered", id: request.id, result }];
    }),
  }))], keyOf);
  const makeHost = () => createBunHost({ log: join(dir, "threads.sqlite"), actorFor: () => memoryActor, keyOf, workspaceSql: false });
  let host = await makeHost();
  try {
    await host.deliver("bun:writer", { type: "MemoryRequested", id: "write-1", method: "remember", args });
    await expect(host.drive()).rejects.toThrow("injected crash");
    const memory = open(); try { expect(memory.history(args.subject)).toHaveLength(1); } finally { memory.close(); }
  } finally { await host.close(); }
  host = await makeHost();
  try {
    await host.recover();
    const writer = await host.read("writer");
    expect(writer.filter(e => e.type === "MemoryAnswered")).toHaveLength(1);
    await host.deliver("bun:reader", { type: "MemoryRequested", id: "read-1", method: "recall", args: { search: "Take B" } });
    await host.drive();
    const answer = (await host.read("reader")).find(e => e.type === "MemoryAnswered")!;
    expect(answer.result).toMatchObject({ items: [{ observation: { subject: args.subject, payload: "Take B" } }] });
    const memory = open(); try { expect(memory.history(args.subject)).toHaveLength(1); } finally { memory.close(); }
    expect(await host.resting()).toBe(true);
  } finally { await host.close(); }
}, 30000);
