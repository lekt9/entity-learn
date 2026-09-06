import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { Memory, importContract, importLegacy, type SourceRunner, type RememberInput } from "../lib/index.js";

const cleanup: (() => void)[] = [];
function fixture(scope = "project:a", adapters: Record<string, SourceRunner> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "entity-memory-test-"));
  const path = join(dir, "memory.sqlite"); let now = 1000;
  const memory = new Memory({ path, scope, clock: () => now, adapters });
  cleanup.push(() => { memory.close(); rmSync(dir, { recursive: true, force: true }); });
  return { memory, dir, path, time: (at: number) => { now = at; } };
}
const input = (subject = "project/video/master-clock", payload: RememberInput["payload"] = "Take B"): RememberInput =>
  ({ subject, title: "Master clock", type: "decision", payload });
const options = (key: string) => ({ key, producer: { kind: "user" as const, reference: "user-statement:1" } });
function source(memory: Memory, id = "issues", namespace = "github/owner/repo") {
  const s = memory.registerSource({ id, namespace, type: "issue", resolver: "adapter", locator: "fixture", format: "json", ttlSeconds: 5,
    schema: { id: "number", title: "title" } }, `register:${id}`);
  expect(s.enabled).toBe(false);
  memory.approveSource(id, s.revision, true, `approve:${id}`);
  return s;
}
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

describe("immutable, scoped and replay-safe memory", () => {
  test("corrections preserve pinned bytes and reject lost updates", () => {
    const f = fixture(); const b = f.memory.remember(input(), options("b"));
    f.time(2000);
    expect(f.memory.remember(input(), options("b"))).toEqual(b);
    expect(() => f.memory.remember(input(undefined, "Take C"), options("missing-cas"))).toThrow("supersedes");
    const c = f.memory.remember({ ...input(undefined, "Take C"), supersedes: b.id }, options("c"));
    expect(f.memory.get(b.id)?.observation.payload).toBe("Take B");
    expect(f.memory.get(b.id)?.state).toBe("superseded");
    expect(f.memory.recall().items[0]?.observation.id).toBe(c.id);
    expect(f.memory.recall({ asOf: 1000 }).items[0]?.observation.id).toBe(b.id);
    expect(f.memory.history(b.subject).map(i => i.observation.id)).toEqual([c.id, b.id]);
    expect(() => f.memory.remember({ ...input(undefined, "Take D"), supersedes: b.id }, options("stale-cas"))).toThrow("supersedes");
  });
  test("same request key cannot acquire a different meaning", () => {
    const { memory } = fixture(); memory.remember(input(), options("once"));
    expect(() => memory.remember(input("other"), options("once"))).toThrow("different input");
  });
  test("payload hashes deduplicate independently of observation receipts", () => {
    const { memory, path } = fixture(); const a = memory.remember(input("a"), options("a")); const b = memory.remember(input("b"), options("b"));
    expect(a.payloadDigest).toBe(b.payloadDigest); expect(a.id).not.toBe(b.id);
    const db = new DatabaseSync(path);
    try {
      expect(db.prepare("SELECT count(*) AS n FROM artifacts").get()).toMatchObject({ n: 1 });
      expect(JSON.stringify(db.prepare("SELECT body FROM journal").all())).not.toContain("Take B");
      db.prepare("UPDATE artifacts SET body=? WHERE digest=?").run(JSON.stringify("Take C"), a.payloadDigest);
      expect(() => memory.get(a.id)).toThrow("Artifact integrity");
      expect(() => memory.rebuild()).toThrow("Artifact integrity");
    } finally { db.close(); }
  });
  test("scope gates exact reads, retrieval, evidence and relationships", () => {
    const { memory, path } = fixture(); const privateRow = memory.remember(input("secret", "private words"), options("a"));
    const other = new Memory({ path, scope: "project:b", clock: () => 1000 });
    try {
      const scopedVersion = memory.recall().sourceVersion;
      expect(other.get(privateRow.id)).toBeNull(); expect(other.recall({ search: "private" }).items).toEqual([]);
      expect(() => other.remember({ ...input(), supports: [privateRow.id] }, options("b"))).toThrow("unavailable");
      other.remember({ ...input(), links: [{ subject: "secret", relation: "related" }] }, options("c"));
      expect(other.recall({ depth: 2 }).items).toHaveLength(1);
      expect(memory.recall().sourceVersion).toBe(scopedVersion);
    } finally { other.close(); }
  });
  test("forget hides pinned history and transitive derived claims, without erasure claims", () => {
    const { memory } = fixture(); const a = memory.remember(input("a"), options("a"));
    const b = memory.remember({ ...input("b"), supports: [a.id] }, options("b"));
    memory.remember({ ...input("c"), supports: [b.id] }, options("c"));
    expect(memory.forget("a", a.id, "forget")).toEqual({ subject: "a", forgotten: true, erased: false });
    expect(memory.get(a.id)).toBeNull(); expect(memory.get(b.id)).toBeNull(); expect(memory.history("a")).toEqual([]);
    expect(memory.recall({ depth: 4 }).items).toEqual([]);
    expect(() => memory.remember(input("a"), options("a"))).toThrow("forgotten");
    expect(() => memory.remember({ ...input("hidden"), supports: [b.id] }, options("hidden"))).toThrow("unavailable");
    expect(memory.journal.events(memory.scope)).toHaveLength(4);
  });
  test("two handles cannot overwrite a changed head", () => {
    const { memory, path } = fixture(); const a = memory.remember(input(), options("a"));
    const other = new Memory({ path, scope: memory.scope, clock: () => 1000 });
    try {
      other.remember({ ...input(undefined, "C"), supersedes: a.id }, options("c"));
      expect(() => memory.remember({ ...input(undefined, "D"), supersedes: a.id }, options("d"))).toThrow("supersedes");
    } finally { other.close(); }
  });
  test("credential material, invalid JSON, future times and cross-version cycles fail closed", () => {
    const { memory } = fixture();
    expect(() => memory.remember(input("key", { api_key: "not-for-memory" }), options("key"))).toThrow("Credential");
    expect(() => memory.remember(input("bad", NaN), options("bad"))).toThrow("finite");
    expect(() => memory.remember({ ...input(), observedAt: 1001 }, options("future"))).toThrow("future");
    expect(() => memory.remember({ ...input(), supports: [`obs_${"a".repeat(64)}`] }, options("cycle"))).toThrow("unavailable");
    expect(() => memory.remember({ ...input(), ttlSeconds: -1 }, options("negative"))).toThrow("integer");
  });
});

describe("explicit refresh", () => {
  test("registration, recall, get, history and rebuild never call a source", async () => {
    let calls = 0;
    const { memory } = fixture("a", { fixture: async () => { calls++; return { data: [{ number: 76, title: "Crash" }] }; } });
    source(memory);
    expect(memory.recall().coverage).toBe("partial"); expect(calls).toBe(0);
    const refreshed = await memory.refresh("issues", { key: "refresh" }); expect(calls).toBe(1);
    await memory.refresh("issues", { key: "refresh" }); expect(calls).toBe(1);
    memory.get(refreshed.observations[0]!); memory.history("github/owner/repo/issue/76"); memory.rebuild(); memory.recall({ depth: 4 });
    expect(calls).toBe(1);
  });
  test("approval pins a recipe revision and starts disabled", async () => {
    const { memory } = fixture();
    const s = memory.registerSource({ id: "a", namespace: "a", type: "thing", resolver: "adapter", locator: "fixture", format: "json", ttlSeconds: 1 }, "register");
    await expect(memory.refresh("a", { key: "r" })).rejects.toThrow("approved");
    expect(() => memory.approveSource("a", "wrong", true, "approve")).toThrow("revision");
    memory.approveSource("a", s.revision, true, "right");
    const next = memory.registerSource({ id: "a", namespace: "a", type: "thing", resolver: "adapter", locator: "different", format: "json", ttlSeconds: 1 }, "new");
    expect(next.enabled).toBe(false);
  });
  test("source failures preserve stale labeled observations and quarantine after three failures", async () => {
    let broken = false;
    const f = fixture("a", { fixture: async () => { if (broken) throw new Error("private provider details"); return { data: [{ number: 76, title: "Crash" }] }; } });
    source(f.memory); await f.memory.refresh("issues", { key: "ok" });
    expect(f.memory.recall().items[0]?.freshness).toBe("fresh");
    broken = true;
    for (let i = 0; i < 3; i++) { f.time(2000 + i); expect((await f.memory.refresh("issues", { key: `bad${i}` })).error).toBe("source_failed"); }
    const result = f.memory.recall(); expect(result.items[0]?.freshness).toBe("stale");
    expect(result.items[0]?.refreshError).toBe("source_failed"); expect(result.reasons).toContain("source_errors");
    expect(JSON.stringify(result)).not.toContain("private provider"); expect(f.memory.sources()[0]?.enabled).toBe(false);
    await expect(f.memory.refresh("issues", { key: "quarantined" })).rejects.toThrow("approved");
  });
  test("TTL boundary is explicit, including zero", async () => {
    const f = fixture("a", { fixture: async () => ({ data: [{ number: 76, title: "Crash" }] }) });
    source(f.memory); await f.memory.refresh("issues", { key: "a" });
    f.time(6000); expect(f.memory.recall().items[0]?.freshness).toBe("stale");
    expect(f.memory.recall({ includeStale: false }).items).toEqual([]);
    const o = f.memory.remember({ ...input(), ttlSeconds: 0 }, options("zero")); expect(f.memory.get(o.id)?.freshness).toBe("stale");
  });
  test("namespaced IDs do not collide; numeric identifiers and Unicode retrieve", async () => {
    const { memory } = fixture("a", { fixture: async () => ({ data: [{ number: 76, title: "Windows 崩溃" }, { number: 1, title: "Other" }] }) });
    source(memory, "one", "github/org/one"); source(memory, "two", "github/org/two");
    await memory.refresh("one", { key: "r1" }); await memory.refresh("two", { key: "r2" });
    expect(memory.recall({ search: "76" }).items.map(i => i.observation.subject).sort()).toEqual(["github/org/one/issue/76", "github/org/two/issue/76"]);
    expect(memory.recall({ search: "1" }).items).toHaveLength(2);
    expect(memory.recall({ search: "崩溃" }).items).toHaveLength(2);
    expect(memory.recall({ subject: "github/org/one/issue/76" }).items).toHaveLength(1);
  });
  test("empty successful refresh removes current entities but preserves snapshots and time travel", async () => {
    let rows = [{ number: 76, title: "Crash" }];
    const f = fixture("a", { fixture: async () => ({ data: rows }) }); source(f.memory);
    const a = await f.memory.refresh("issues", { key: "first" }); f.time(2000); rows = [];
    await f.memory.refresh("issues", { key: "empty" });
    expect(f.memory.recall().items).toEqual([]); expect(f.memory.get(a.observations[0]!)?.observation.payload).toEqual({ number: 76, title: "Crash" });
    expect(f.memory.recall({ asOf: 1000 }).items).toHaveLength(1);
  });
  test("unkeyed array identities do not change when the collection shrinks to one row", async () => {
    let rows = [{ title: "one" }, { title: "two" }];
    const { memory } = fixture("a", { fixture: async () => ({ data: rows }) });
    const registered = memory.registerSource({ id: "unkeyed", namespace: "array", type: "row", resolver: "adapter", locator: "fixture", format: "json", ttlSeconds: 5 }, "register");
    memory.approveSource(registered.id, registered.revision, true, "approve");
    await memory.refresh(registered.id, { key: "first" });
    const original = memory.recall({ search: "one" }).items[0]!.observation.subject;
    rows = [{ title: "one" }]; await memory.refresh(registered.id, { key: "second" });
    expect(memory.recall().items[0]?.observation.subject).toBe(original);
    expect(memory.history(original)).toHaveLength(2);
  });
  test("schema drift and duplicate identities cannot partially publish a refresh", async () => {
    let data: unknown = [{ number: 76, title: "Crash" }];
    const { memory } = fixture("a", { fixture: async () => ({ data: data as never }) }); source(memory);
    const a = await memory.refresh("issues", { key: "a" });
    data = [{ number: 76, title: "Changed" }, { no_number: 2, title: "Bad" }];
    expect((await memory.refresh("issues", { key: "bad" })).error).toBe("schema_drift");
    expect(memory.recall().items[0]?.observation.id).toBe(a.observations[0]);
    data = [{ number: 76, title: "Changed" }, { number: 76, title: "Duplicate" }];
    expect((await memory.refresh("issues", { key: "dup" })).error).toBe("schema_drift");
  });
  test("forgotten entities are never restored by a later refresh", async () => {
    const f = fixture("a", { fixture: async () => ({ data: [{ number: 76, title: "Crash" }] }) }); source(f.memory);
    const a = await f.memory.refresh("issues", { key: "a" }); f.memory.forget("github/owner/repo/issue/76", a.observations[0]!, "forget");
    f.time(2000); expect((await f.memory.refresh("issues", { key: "b" })).observations).toEqual([]);
    expect(f.memory.recall({ asOf: 1000 }).items).toEqual([]);
  });
  test("a superseded concurrent refresh cannot overwrite newer data", async () => {
    let release: (() => void) | undefined;
    let slow = true;
    const { memory } = fixture("a", { fixture: async () => { if (slow) await new Promise<void>(r => { release = r; }); return { data: [{ number: 76, title: slow ? "old" : "new" }] }; } });
    source(memory);
    const pending = memory.refresh("issues", { key: "slow" }); await new Promise(r => setTimeout(r, 5));
    slow = false; const newer = await memory.refresh("issues", { key: "fast" }); release!();
    await expect(pending).rejects.toThrow("changed");
    expect(memory.recall().items[0]?.observation.id).toBe(newer.observations[0]);
  });
  test("timeouts and oversized responses are bounded", async () => {
    const f = fixture("a", { fixture: async () => new Promise(() => {}) }); source(f.memory);
    expect((await f.memory.refresh("issues", { key: "timeout", timeoutMs: 5 })).error).toBe("timeout");
    const g = fixture("a", { fixture: async () => ({ data: [{ number: 76, title: "x".repeat(100) }] }) }); source(g.memory);
    expect((await g.memory.refresh("issues", { key: "large", maxBytes: 10 })).error).toBe("too_large");
  });
  test.skipIf(process.platform === "win32")("non-regular files fail promptly, before an open can block", async () => {
    const { memory, dir } = fixture(); const path = join(dir, "pipe"); execFileSync("mkfifo", [path]);
    const s = memory.registerSource({ id: "pipe", namespace: "pipe", type: "text", resolver: "file", locator: path, format: "text", ttlSeconds: 1 }, "register");
    memory.approveSource(s.id, s.revision, true, "approve");
    const failure = await memory.refresh(s.id, { key: "read", timeoutMs: 1000 });
    expect(failure.error).toBe("too_large");
    expect(await memory.refresh(s.id, { key: "read", timeoutMs: 1000 })).toEqual(failure);
  });
  test("file reads are explicit and snapshots survive file edits", async () => {
    const f = fixture(); const path = join(f.dir, "memory.md"); writeFileSync(path, "We chose Take B.");
    const s = f.memory.registerSource({ id: "notes", namespace: "project", type: "notes", resolver: "file", locator: path, format: "text", ttlSeconds: 10 }, "source");
    f.memory.approveSource("notes", s.revision, true, "approve");
    const a = await f.memory.refresh("notes", { key: "a" }); writeFileSync(path, "We chose Take C.");
    expect(f.memory.get(a.observations[0]!)?.observation.payload).toEqual({ text: "We chose Take B." });
    expect((await f.memory.refresh("notes", { key: "b" })).error).toBeNull();
    expect(f.memory.recall().items[0]?.observation.payload).toEqual({ text: "We chose Take C." });
  });
});

describe("bounded evidence projections", () => {
  test("current dependencies invalidate transitively, historical citations do not", () => {
    const f = fixture(); const a = f.memory.remember(input("a"), options("a"));
    const b = f.memory.remember({ ...input("b"), dependsOn: [a.id] }, options("b"));
    const c = f.memory.remember({ ...input("c"), dependsOn: [b.id] }, options("c"));
    const historical = f.memory.remember({ ...input("historical"), supports: [a.id] }, options("hist"));
    f.time(2000); f.memory.remember({ ...input("a", "C"), supersedes: a.id }, options("a2"));
    expect(f.memory.get(c.id)?.freshness).toBe("stale"); expect(f.memory.get(historical.id)?.freshness).toBe("not-applicable");
  });
  test("graph expansion is explicit and constrained by nodes and bytes", () => {
    const { memory } = fixture(); const a = memory.remember(input("a"), options("a"));
    memory.remember({ ...input("b"), supports: [a.id] }, options("b"));
    expect(memory.recall({ subject: "b", depth: 0 }).items).toHaveLength(1);
    expect(memory.recall({ subject: "b", depth: 1 }).items).toHaveLength(2);
    const bounded = memory.recall({ subject: "b", depth: 4, maxNodes: 1 });
    expect(bounded.items).toHaveLength(1); expect(bounded.reasons).toContain("node_budget");
    const tiny = memory.recall({ maxBytes: 512 }); expect(tiny.items).toEqual([]); expect(tiny.reasons).toContain("byte_budget");
    expect(Buffer.byteLength(JSON.stringify(tiny))).toBe(tiny.bytes); expect(tiny.bytes).toBeLessThanOrEqual(512);
  });
  test("candidate and result caps disclose incomplete coverage", () => {
    const { memory } = fixture(); for (let i = 0; i < 4; i++) memory.remember(input(String(i)), options(String(i)));
    expect(memory.recall({ maxCandidates: 2 }).reasons).toContain("candidate_budget");
    expect(memory.recall({ limit: 1 }).reasons).toContain("result_budget");
  });
  test("valid time and observation expiry are separate", () => {
    const f = fixture(); const a = f.memory.remember({ ...input(), validFrom: 2000, validTo: 3000 }, options("a"));
    expect(f.memory.get(a.id)?.freshness).toBe("stale"); f.time(2000); expect(f.memory.get(a.id)?.freshness).toBe("not-applicable");
    f.time(3000); expect(f.memory.get(a.id)?.freshness).toBe("stale");
  });
});

describe("journal and imports", () => {
  test("projections rebuild without changing citations, forgotten state or source health", async () => {
    const { memory, path } = fixture(); const a = memory.remember(input("a"), options("a")); memory.remember(input("b"), options("b"));
    memory.forget("a", a.id, "forget"); const before = memory.recall();
    const raw = new DatabaseSync(path); raw.exec("DELETE FROM observations; DELETE FROM heads; DELETE FROM sources"); raw.close();
    expect(memory.rebuild().events).toBe(3); expect(memory.recall()).toEqual(before); expect(memory.get(a.id)).toBeNull();
  });
  test("tampered payloads fail reads, and damaged journal rebuild rolls back", () => {
    const { memory, path } = fixture(); const a = memory.remember(input(), options("a"));
    const raw = new DatabaseSync(path);
    raw.prepare("UPDATE observations SET body=? WHERE id=?").run(JSON.stringify({ ...a, payload: "tampered" }), a.id);
    expect(() => memory.get(a.id)).toThrow("integrity"); memory.rebuild();
    raw.exec("UPDATE journal SET digest='broken' WHERE seq=1");
    expect(() => memory.rebuild()).toThrow("chain"); expect(memory.get(a.id)?.observation.payload).toBe("Take B"); raw.close();
  });
  test("Contract imports verify existing artifact byte digests, not self-asserted trust", () => {
    const { memory } = fixture(); const payload = { answer: 42 };
    const hash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    const row = { event: "neuron_transaction", rows: [{ event: "neuron_skill_node_settled", evidence_digest: hash, evidence_payload: payload }] };
    const result = importContract(memory, row); expect(result.imported).toHaveLength(1);
    expect(importContract(memory, row)).toEqual(result);
    expect(memory.get(result.imported[0]!)?.observation.producer.kind).toBe("contract");
    const second = importContract(memory, { ...row.rows[0], execution_id: "different-settlement" });
    expect(second.imported[0]).not.toBe(result.imported[0]);
    expect(memory.get(second.imported[0]!)?.observation.payloadDigest).toBe(memory.get(result.imported[0]!)?.observation.payloadDigest);
    row.rows[0]!.evidence_payload.answer = 99;
    expect(() => importContract(memory, row)).toThrow("digest mismatch");
  });
  test("legacy migration ignores dangerous commands and preserves stale cache timestamps", () => {
    const { memory, dir } = fixture(); const marker = join(dir, "must-not-exist");
    const v1 = { version: 1, pointers: [{ id: "ptr1", command: `touch ${marker}`, entity_type: "issue", id_field: "number", title_field: "title" }],
      cache: { ptr1: { fetched_at: new Date(500).toISOString(), data: [{ number: 76, title: "Crash" }] } } };
    const result = importLegacy(memory, v1); expect(result.imported).toHaveLength(1); expect(existsSync(marker)).toBe(false);
    expect(importLegacy(memory, v1)).toEqual(result);
    const row = memory.recall().items[0]!; expect(row.freshness).toBe("stale"); expect(row.observation.observedAt).toBe(500);
    expect(JSON.stringify(memory.journal.events(memory.scope))).not.toContain("touch");
    const map = importLegacy(memory, { version: 1, pointers: [{ id: "map", entity_type: "record", result_shape: "object_of_objects", id_field: "map-key" }],
      cache: { map: { fetched_at: new Date(500).toISOString(), data: { one: { title: "Same content" }, two: { title: "Same content" } } } } });
    expect(map.imported).toHaveLength(2);
    expect(map.imported.map(id => memory.get(id)?.observation.subject)).toEqual(["legacy/map/record/one", "legacy/map/record/two"]);
  });
});
