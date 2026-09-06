import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Memory } from "../lib/memory.js";
import { tardigradeLogSource, type TardigradeLogOptions, type TardigradeLogRow } from "../lib/tardigrade-logs.js";

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
function setup(options: Partial<TardigradeLogOptions> = {}) {
  const rows: TardigradeLogRow[] = [
    { seq: 1, event: { type: "MessageReceived", text: "Use Take B", at: 10 } },
    { seq: 2, event: { type: "PackageCalled", name: "remember", callId: "call-1", code: "do not execute this" } },
    { seq: 3, event: { type: "TurnCompleted", output: "done" } },
  ];
  let calls = 0;
  const log = tardigradeLogSource({ id: "research-log", actor: "researcher", thread: "run-1",
    read: async ({ after, limit }) => { calls++; return rows.slice(after, after + limit); }, ...options });
  const dir = mkdtempSync(join(tmpdir(), "entity-logs-"));
  const memory = new Memory({ path: join(dir, "memory.sqlite"), scope: "project", adapters: { [log.source.locator]: log.run } });
  cleanup.push(() => { memory.close(); rmSync(dir, { recursive: true, force: true }); });
  const source = memory.registerSource(log.source, "register");
  memory.approveSource(source.id, source.revision, true, "approve");
  return { memory, source, rows, calls: () => calls };
}

test("log tools become episode entities without replaying logged calls; default excludes content", async () => {
  const f = setup(); expect(f.calls()).toBe(0);
  expect(f.memory.recall().items).toEqual([]); expect(f.calls()).toBe(0);
  const result = await f.memory.refresh(f.source.id, { key: "read" });
  expect(result.error).toBeNull(); expect(result.coverage).toEqual({ complete: true, reasons: [], nextAfter: 3 });
  const found = f.memory.recall({ search: "PackageCalled", kind: "episode" });
  expect(found.items).toHaveLength(1);
  const o = found.items[0]!.observation;
  expect(o.subject).toBe("tardigrade/researcher/run-1/event/2");
  expect(o.producer.evidenceReference).toBe("tardigrade-log:researcher/run-1");
  expect(o.payload).toMatchObject({ reference: "tardigrade-log:researcher/run-1#2", projection: "metadata-only" });
  expect(JSON.stringify(o)).not.toContain("do not execute"); expect(JSON.stringify(o)).not.toContain("Use Take B");
  f.memory.get(o.id); f.memory.history(o.subject); f.memory.rebuild();
  await f.memory.refresh(f.source.id, { key: "read" }); expect(f.calls()).toBe(1);
});

test("host-selected log content composes with entities and exact evidence, without granting authority", async () => {
  const f = setup({ project: row => ({ type: row.event.type, text: String(row.event.text ?? "") }),
    relate: row => row.seq === 1 ? [{ subject: "decision/master-clock", relation: "mentions" }] : [], policyVersion: "safe-text-v1" });
  f.memory.remember({ subject: "decision/master-clock", type: "decision", title: "Master clock", payload: "Take B" },
    { key: "decision", producer: { kind: "user", reference: "user-statement:1" } });
  const imported = await f.memory.refresh(f.source.id, { key: "read" });
  const episode = f.memory.get(imported.observations[0]!)!.observation;
  expect(episode.supports).toEqual([]); expect(episode.dependsOn).toEqual([]);
  const graph = f.memory.recall({ subject: episode.subject, depth: 1 });
  expect(graph.items.map(item => item.observation.type)).toEqual(["event", "decision"]);
  expect(graph.items[1]?.via).toBe("related");
  const summary = f.memory.remember({ subject: "summary/run-1", title: "Run summary", type: "summary", payload: "The run discussed Take B", supports: [episode.id] },
    { key: "summary", producer: { kind: "agent", reference: "summarizer:1" } });
  f.memory.forget(episode.subject, episode.id, "forget");
  expect(f.memory.get(summary.id)).toBeNull();
});

test("log windows disclose event/byte caps and sequence cursors, and reject filtered or broken order", async () => {
  const f = setup({ maxEvents: 1 });
  const result = await f.memory.refresh(f.source.id, { key: "read" });
  expect(result.coverage).toEqual({ complete: false, reasons: ["event_limit"], nextAfter: 1 });
  expect(f.memory.recall().reasons).toContain("source_partial");
  const page = setup({ after: 1 });
  expect((await page.memory.refresh(page.source.id, { key: "read" })).coverage).toEqual({ complete: false, reasons: ["log_window"], nextAfter: 3 });
  const tiny = setup();
  expect((await tiny.memory.refresh(tiny.source.id, { key: "read", maxBytes: 20 })).coverage)
    .toEqual({ complete: false, reasons: ["byte_limit"], nextAfter: 0 });
  const broken = setup({ read: async () => [{ seq: 2, event: { type: "TurnCompleted" } }] });
  expect((await broken.memory.refresh(broken.source.id, { key: "read" })).error).toBe("schema_drift");
  expect(broken.memory.recall().items).toEqual([]);
});

test("log policy is host-versioned and selected credentials fail admission", async () => {
  expect(() => tardigradeLogSource({ id: "log", actor: "a", thread: "t", read: async () => [], project: () => null })).toThrow("policyVersion");
  const f = setup({ project: () => ({ api_key: "never store this" }), policyVersion: "bad-policy" });
  expect((await f.memory.refresh(f.source.id, { key: "read" })).error).toBe("sensitive_material");
  expect(f.memory.recall().items).toEqual([]);
});
