#!/usr/bin/env node

// lib/sources-node.ts
import { open, realpath } from "node:fs/promises";
import { constants } from "node:fs";

// lib/codec.ts
import { createHash } from "node:crypto";

// lib/types.ts
var MemoryError = class extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = "MemoryError";
  }
};

// lib/codec.ts
var MAX_PAYLOAD_BYTES = 64 * 1024;
var MAX_EVENT_BYTES = 1024 * 1024;
var sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
var byteLength = (value) => Buffer.byteLength(JSON.stringify(value));
function canonical(value, depth = 0) {
  if (depth > 24) throw new MemoryError("invalid_input", "JSON nesting exceeds 24 levels");
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonical(v, depth + 1)).join(",")}]`;
  if (typeof value === "object" && value !== null && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k], depth + 1)}`).join(",")}}`;
  }
  throw new MemoryError("invalid_input", "Expected finite, plain JSON data");
}
var digest = (domain, value) => sha256(`${domain}
${canonical(value)}`);
function observationId(content) {
  const { payload: _payload, ...node } = content;
  return `obs_${digest("entity-learn.observation/v1", node)}`;
}
var clone = (value) => JSON.parse(canonical(value));
var fail = (code, message) => {
  throw new MemoryError(code, message);
};
function object(value, allowed) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return fail("invalid_input", "Expected an object");
  const obj = value;
  for (const key of Object.keys(obj)) if (!allowed.includes(key)) fail("invalid_input", `Unknown field: ${key}`);
  return obj;
}
function text(value, field, max = 512) {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\u0000-\u001f]/.test(value))
    return fail("invalid_input", `${field} must be non-empty text, at most ${max} characters, without control characters`);
  return value;
}
function number(value, field, min, max) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    return fail("invalid_input", `${field} must be an integer between ${min} and ${max}`);
  return value;
}
function receipt(value) {
  if (typeof value !== "string" || !/^obs_[a-f0-9]{64}$/.test(value)) return fail("invalid_input", "Invalid observation reference");
  return value;
}
function safePayload(value) {
  const bytes = canonical(value);
  if (Buffer.byteLength(bytes) > MAX_PAYLOAD_BYTES) fail("too_large", "Payload exceeds 64 KiB; chunk it explicitly");
  assertNoSecrets(value);
  return JSON.parse(bytes);
}
function assertNoSecrets(value) {
  const bytes = canonical(value);
  if (/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:github_pat_|ghp_|xox[baprs]-|sk-(?:proj-|ant-)?)[a-zA-Z0-9_-]{16,}|Authorization\s*:\s*Bearer\s+\S+|\bAKIA[A-Z0-9]{16}\b/i.test(bytes))
    fail("sensitive_material", "Credential-shaped material must not enter memory");
  const walk = (v) => {
    if (Array.isArray(v)) {
      v.forEach(walk);
      return;
    }
    if (v === null || typeof v !== "object") return;
    for (const [k, x] of Object.entries(v)) {
      if (/^(?:authorization|password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret)$/i.test(k) && x !== null && x !== "" && x !== "[REDACTED]") fail("sensitive_material", "Credential fields must be removed before admission");
      walk(x);
    }
  };
  walk(value);
}
function rememberInput(value) {
  const v = object(value, ["subject", "title", "type", "payload", "kind", "supersedes", "observedAt", "ttlSeconds", "validFrom", "validTo", "supports", "dependsOn", "links"]);
  text(v.subject, "subject");
  text(v.title, "title", 1e3);
  text(v.type, "type", 80);
  safePayload(v.payload);
  assertNoSecrets(v);
  if (v.kind !== void 0 && !["fact", "episode", "skill", "entity"].includes(String(v.kind))) fail("invalid_input", "Unknown memory kind");
  if (v.supersedes !== void 0) receipt(v.supersedes);
  for (const k of ["observedAt", "validFrom", "validTo"]) if (v[k] !== void 0) number(v[k], k, 0, 864e13);
  if (v.validFrom !== void 0 && v.validTo !== void 0 && Number(v.validTo) <= Number(v.validFrom)) fail("invalid_input", "validTo must be after validFrom");
  if (v.ttlSeconds !== void 0) number(v.ttlSeconds, "ttlSeconds", 0, 31536e3);
  for (const k of ["supports", "dependsOn"]) if (v[k] !== void 0) {
    if (!Array.isArray(v[k]) || v[k].length > 16) fail("invalid_input", `${k} must contain at most 16 references`);
    v[k].forEach(receipt);
  }
  if (v.links !== void 0) {
    if (!Array.isArray(v.links) || v.links.length > 16) fail("invalid_input", "links must contain at most 16 entries");
    for (const link of v.links) {
      const l = object(link, ["subject", "relation"]);
      text(l.subject, "link.subject");
      text(l.relation, "link.relation", 80);
    }
  }
  return clone(v);
}
function sourceInput(value) {
  const v = object(value, ["id", "namespace", "type", "resolver", "locator", "format", "ttlSeconds", "kind", "schema"]);
  text(v.id, "id", 160);
  text(v.namespace, "namespace");
  text(v.type, "type", 80);
  text(v.locator, "locator", 4096);
  if (!["file", "adapter"].includes(String(v.resolver))) fail("invalid_input", "Only file and host-owned adapter resolvers are supported");
  if (!["json", "jsonl", "text"].includes(String(v.format))) fail("invalid_input", "format must be json, jsonl, or text");
  number(v.ttlSeconds, "ttlSeconds", 0, 31536e3);
  if (v.kind !== void 0 && !["fact", "episode", "skill", "entity"].includes(String(v.kind))) fail("invalid_input", "Unknown memory kind");
  if (v.schema !== void 0) {
    const s = object(v.schema, ["id", "title", "status"]);
    Object.entries(s).forEach(([k, x]) => text(x, `schema.${k}`, 80));
  }
  assertNoSecrets(v);
  return clone(v);
}
function sourceCoverage(value) {
  const v = object(value, ["complete", "reasons", "nextAfter"]);
  if (typeof v.complete !== "boolean" || !Array.isArray(v.reasons) || v.reasons.length > 8) fail("invalid_input", "Invalid source coverage");
  for (const reason of v.reasons) {
    if (!/^[a-z_]+$/.test(text(reason, "coverage reason", 80))) fail("invalid_input", "Coverage reasons must be codes");
  }
  if (v.complete !== (v.reasons.length === 0)) fail("invalid_input", "Source coverage and reasons disagree");
  if (v.nextAfter !== void 0) number(v.nextAfter, "nextAfter", 0, Number.MAX_SAFE_INTEGER);
  return clone(v);
}
function recallInput(value) {
  const v = object(value, ["search", "subject", "type", "kind", "asOf", "limit", "maxBytes", "maxCandidates", "maxNodes", "depth", "includeStale"]);
  if (v.search !== void 0 && v.search !== "") text(v.search, "search", 1e3);
  if (v.subject !== void 0) text(v.subject, "subject");
  if (v.type !== void 0) text(v.type, "type", 80);
  if (v.kind !== void 0 && !["fact", "episode", "skill", "entity"].includes(String(v.kind))) fail("invalid_input", "Unknown memory kind");
  if (v.asOf !== void 0) number(v.asOf, "asOf", 0, 864e13);
  for (const [k, min, max] of [["limit", 1, 100], ["maxBytes", 512, 262144], ["maxCandidates", 1, 1e4], ["maxNodes", 1, 500], ["depth", 0, 4]])
    if (v[k] !== void 0) number(v[k], k, min, max);
  if (v.includeStale !== void 0 && typeof v.includeStale !== "boolean") fail("invalid_input", "includeStale must be boolean");
  return clone(v);
}

// lib/sources-node.ts
async function readBoundedFile(path, maxBytes) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes) fail("too_large", "Source is not a bounded regular file");
    const bytes = Buffer.alloc(maxBytes + 1);
    let size = 0;
    while (size < bytes.length) {
      const read = await file.read(bytes, size, bytes.length - size, null);
      if (read.bytesRead === 0) break;
      size += read.bytesRead;
    }
    if (size > maxBytes) fail("too_large", "Source grew beyond the read budget");
    return bytes.subarray(0, size);
  } finally {
    await file.close();
  }
}
async function readFileSource(source, maxBytes) {
  if (await realpath(source.locator) !== source.locator) fail("source_moved", "Registered file path changed; register its canonical location again");
  const content = new TextDecoder("utf-8", { fatal: true }).decode(await readBoundedFile(source.locator, maxBytes));
  let data;
  if (source.format === "text") data = { text: content };
  else if (source.format === "jsonl") data = content.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
  else data = JSON.parse(content);
  return { data: safePayload(data) };
}

// lib/cli.ts
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

// lib/memory.ts
import { realpathSync } from "node:fs";

// lib/journal.ts
var ZERO = "0".repeat(64);
var MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;
var MAX_ARCHIVE_ROWS = 16384;
var Journal = class {
  constructor(db) {
    this.db = db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS journal (
        seq INTEGER PRIMARY KEY, scope TEXT NOT NULL, request_key TEXT NOT NULL,
        request_digest TEXT NOT NULL, previous TEXT NOT NULL, digest TEXT NOT NULL, body TEXT NOT NULL,
        UNIQUE(scope, request_key));
      CREATE TABLE IF NOT EXISTS artifacts (digest TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS observations (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, subject TEXT NOT NULL, type TEXT NOT NULL,
        kind TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS observation_scope ON observations(scope, seq);
      CREATE INDEX IF NOT EXISTS observation_subject ON observations(scope, subject, seq);
      CREATE TABLE IF NOT EXISTS heads (
        scope TEXT NOT NULL, subject TEXT NOT NULL, observation TEXT NOT NULL, forgotten INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(scope, subject));
      CREATE TABLE IF NOT EXISTS sources (scope TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(scope,id));`);
  }
  close() {
    this.db.close();
  }
  scopeVersion(scope) {
    return Number(this.db.prepare("SELECT COUNT(*) AS n FROM journal WHERE scope=?").get(scope).n);
  }
  depth = 0;
  inside(fn) {
    this.depth++;
    try {
      return fn();
    } finally {
      this.depth--;
    }
  }
  transaction(fn) {
    if (this.depth) return fail("nested_write", "A read snapshot cannot be escalated to a write");
    return this.db.transaction(() => this.inside(fn));
  }
  /** One consistent snapshot; nested reads share it, including heads and suppression checks. */
  read(fn) {
    return this.depth ? fn() : this.db.read(() => this.inside(fn));
  }
  /** Host-only atomic projection updates. Does not create evidence or advance the journal. */
  derive(fn) {
    return this.transaction(fn);
  }
  prior(scope, key, fingerprint) {
    const row = this.db.prepare("SELECT request_digest, body FROM journal WHERE scope=? AND request_key=?").get(scope, key);
    if (!row) return void 0;
    if (row.request_digest !== fingerprint) return fail("idempotency_conflict", "This request key was already used with different input");
    return this.hydrate(JSON.parse(String(row.body)));
  }
  artifact(hash) {
    const row = this.db.prepare("SELECT body FROM artifacts WHERE digest=?").get(hash);
    if (!row) return fail("corrupt_store", "Referenced artifact is missing");
    const payload = JSON.parse(String(row.body));
    if (digest("entity-learn.payload/v1", payload) !== hash) fail("corrupt_store", "Artifact integrity check failed");
    return payload;
  }
  hydrate(event) {
    return { ...event, observations: event.observations.map((o) => ({ ...o, payload: this.artifact(o.payloadDigest) })) };
  }
  storeArtifacts(event) {
    const observations = event.observations.map(({ payload, ...o }) => {
      this.db.prepare("INSERT OR IGNORE INTO artifacts VALUES(?,?)").run(o.payloadDigest, canonical(payload));
      this.artifact(o.payloadDigest);
      return o;
    });
    return { ...event, observations };
  }
  commit(scope, key, request, create) {
    const fingerprint = digest("entity-learn.request/v1", request);
    return this.transaction(() => {
      const previous = this.prior(scope, key, fingerprint);
      if (previous) return previous;
      const event = create(fingerprint);
      if (Buffer.byteLength(canonical(event)) > MAX_EVENT_BYTES) fail("too_large", "Atomic observation batch exceeds 1 MiB");
      const stored = this.storeArtifacts(event);
      const body = canonical(stored);
      const head = this.db.prepare("SELECT seq, digest FROM journal ORDER BY seq DESC LIMIT 1").get();
      const seq = Number(head?.seq ?? 0) + 1;
      const parent = String(head?.digest ?? ZERO);
      const hash = digest("entity-learn.journal/v1", { seq, previous: parent, event: stored });
      this.db.prepare("INSERT INTO journal VALUES (?,?,?,?,?,?,?)").run(seq, scope, key, fingerprint, parent, hash, body);
      this.project(event, seq);
      return event;
    });
  }
  project(event, seq) {
    for (const observation of event.observations) {
      this.db.prepare("INSERT INTO observations VALUES (?,?,?,?,?,?,?)").run(
        observation.id,
        observation.scope,
        observation.subject,
        observation.type,
        observation.kind,
        seq,
        canonical(Object.fromEntries(Object.entries(observation).filter(([key]) => key !== "payload")))
      );
      this.db.prepare(`INSERT INTO heads(scope,subject,observation,forgotten) VALUES(?,?,?,0)
        ON CONFLICT(scope,subject) DO UPDATE SET observation=excluded.observation`).run(event.scope, observation.subject, observation.id);
    }
    if (event.source) this.db.prepare(`INSERT INTO sources VALUES(?,?,?) ON CONFLICT(scope,id) DO UPDATE SET body=excluded.body`).run(event.scope, event.source.id, canonical(event.source));
    if (event.operation === "forget" && event.subject) this.db.prepare("UPDATE heads SET forgotten=1 WHERE scope=? AND subject=?").run(event.scope, event.subject);
  }
  head(scope, subject) {
    const row = this.db.prepare("SELECT observation,forgotten FROM heads WHERE scope=? AND subject=?").get(scope, subject);
    return row ? { id: String(row.observation), forgotten: row.forgotten === 1 } : void 0;
  }
  observation(scope, id) {
    const row = this.db.prepare("SELECT body FROM observations WHERE scope=? AND id=?").get(scope, id);
    if (!row) return void 0;
    const stored = JSON.parse(String(row.body));
    if ("payload" in stored) fail("corrupt_store", "Observation integrity check failed: payload must be content-addressed");
    const observation = { ...stored, payload: this.artifact(stored.payloadDigest) };
    const { id: saved, ...content } = observation;
    if (saved !== id || observation.scope !== scope || observationId(content) !== saved || digest("entity-learn.payload/v1", observation.payload) !== observation.payloadDigest)
      return fail("corrupt_store", "Observation integrity check failed");
    return observation;
  }
  checkedSource(source) {
    const { revision, enabled, lastSuccess: _success, lastAttemptAt: _at, error: _error, failures: _failures, coverage: _coverage, ...recipe } = source;
    if (typeof enabled !== "boolean" || digest("entity-learn.source/v1", sourceInput(recipe)) !== revision)
      fail("corrupt_store", "Source recipe integrity check failed; execution refused");
    return source;
  }
  source(scope, id, asOf) {
    if (asOf !== void 0) {
      const row2 = this.db.prepare(`SELECT body FROM journal WHERE scope=? AND json_extract(body,'$.source.id')=?
        AND json_extract(body,'$.recordedAt')<=? ORDER BY seq DESC LIMIT 1`).get(scope, id, asOf);
      return row2 ? this.checkedSource(JSON.parse(String(row2.body)).source) : void 0;
    }
    const row = this.db.prepare("SELECT body FROM sources WHERE scope=? AND id=?").get(scope, id);
    return row ? this.checkedSource(JSON.parse(String(row.body))) : void 0;
  }
  sources(scope) {
    return this.db.prepare("SELECT body FROM sources WHERE scope=? ORDER BY id").all(scope).map((r) => this.checkedSource(JSON.parse(String(r.body))));
  }
  candidates(scope, input) {
    const conditions = ["o.scope=?", "h.forgotten=0"];
    const args = [scope];
    if (input.subject !== void 0) {
      conditions.push("o.subject=?");
      args.push(input.subject);
    }
    if (input.type !== void 0) {
      conditions.push("o.type=?");
      args.push(input.type);
    }
    if (input.kind !== void 0) {
      conditions.push("o.kind=?");
      args.push(input.kind);
    }
    if (input.asOf === void 0) conditions.push("h.observation=o.id");
    else {
      conditions.push("json_extract(o.body,'$.recordedAt')<=?");
      args.push(input.asOf);
      conditions.push(`NOT EXISTS(SELECT 1 FROM observations newer WHERE newer.scope=o.scope AND newer.subject=o.subject
        AND newer.seq>o.seq AND json_extract(newer.body,'$.recordedAt')<=?)`);
      args.push(input.asOf);
    }
    args.push(input.cap);
    const rows = this.db.prepare(`SELECT o.id FROM observations o JOIN heads h ON h.scope=o.scope AND h.subject=o.subject
      WHERE ${conditions.join(" AND ")} ORDER BY o.seq DESC,o.id LIMIT ?`).all(...args);
    return rows.map((r) => this.observation(scope, String(r.id)));
  }
  /** Keyset paging, not recent-N preselection. Canonical hydration remains authoritative. */
  page(scope, input) {
    const conditions = ["o.scope=?", "h.forgotten=0", "h.observation=o.id", "o.id>?"];
    const args = [scope, input.after ?? ""];
    for (const field of ["type", "kind"]) if (input[field] !== void 0) {
      conditions.push(`o.${field}=?`);
      args.push(input[field]);
    }
    args.push(input.limit);
    return this.db.prepare(`SELECT o.id FROM observations o JOIN heads h ON h.scope=o.scope AND h.subject=o.subject
      WHERE ${conditions.join(" AND ")} ORDER BY o.id LIMIT ?`).all(...args).map((row) => this.observation(scope, String(row.id)));
  }
  hasDerived() {
    return !!this.db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name='derived'").get();
  }
  /** Disposable, scoped derived data. Never exported as evidence or used without canonical joins.
   * Lazy schema: reading a pre-index database remains possible on a read-only connection. */
  derived(scope, namespace, key) {
    if (!this.hasDerived()) return void 0;
    const row = this.db.prepare("SELECT body,digest FROM derived WHERE scope=? AND namespace=? AND key=?").get(scope, namespace, key);
    if (!row) return void 0;
    const value = JSON.parse(String(row.body));
    if (digest("entity-learn.derived/v1", { scope, namespace, key, value }) !== row.digest) fail("corrupt_store", "Derived data integrity check failed");
    return value;
  }
  putDerived(scope, namespace, key, value) {
    const body = canonical(value);
    if (Buffer.byteLength(body) > MAX_EVENT_BYTES) fail("too_large", "Derived entry exceeds its bound");
    this.db.exec(`CREATE TABLE IF NOT EXISTS derived (
      scope TEXT NOT NULL, namespace TEXT NOT NULL, key TEXT NOT NULL, body TEXT NOT NULL, digest TEXT NOT NULL,
      PRIMARY KEY(scope, namespace, key))`);
    this.db.prepare("INSERT OR IGNORE INTO derived VALUES(?,?,?,?,?)").run(
      scope,
      namespace,
      key,
      body,
      digest("entity-learn.derived/v1", { scope, namespace, key, value })
    );
  }
  clearDerived(scope, namespace) {
    if (!this.hasDerived()) return;
    this.db.prepare("DELETE FROM derived WHERE scope=? AND namespace=?").run(scope, namespace);
  }
  history(scope, subject, limit) {
    const rows = this.db.prepare("SELECT id FROM observations WHERE scope=? AND subject=? ORDER BY seq DESC LIMIT ?").all(scope, subject, limit);
    return rows.map((r) => this.observation(scope, String(r.id)));
  }
  /** Validates the canonical chain; rebuilding never executes a source. */
  rebuild() {
    return this.transaction(() => {
      this.db.exec("DELETE FROM observations; DELETE FROM heads; DELETE FROM sources;");
      if (this.hasDerived()) this.db.exec("DELETE FROM derived;");
      return this.verifyJournal(true);
    });
  }
  verifyJournal(project) {
    let parent = ZERO;
    let seq = 0;
    let observations = 0;
    for (const raw of this.db.prepare("SELECT * FROM journal ORDER BY seq").iterate()) {
      const row = raw;
      const stored = JSON.parse(String(row.body));
      seq++;
      if (row.seq !== seq || row.previous !== parent || stored.version !== 1 || stored.scope !== row.scope || stored.key !== row.request_key || stored.requestDigest !== row.request_digest || digest("entity-learn.journal/v1", { seq, previous: parent, event: stored }) !== row.digest)
        fail("corrupt_store", "Journal chain verification failed; projections were not replaced");
      const event = this.hydrate(stored);
      for (const o of event.observations) {
        const { id, ...content } = o;
        if (o.scope !== event.scope || observationId(content) !== id || digest("entity-learn.payload/v1", o.payload) !== o.payloadDigest) fail("corrupt_store", "Invalid journal observation");
      }
      if (project) this.project(event, seq);
      observations += event.observations.length;
      parent = String(row.digest);
    }
    return { events: seq, observations, root: parent };
  }
  /** Export authority is separate from recall: this contains suppressed historical payloads. */
  exportArchive(scope) {
    text(scope, "scope", 256);
    return this.read(() => {
      if (this.db.prepare("SELECT scope FROM journal WHERE scope<>? LIMIT 1").get(scope))
        fail("scope_mismatch", "Archive requires a dedicated single-scope store");
      const budget = this.db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(length(CAST(body AS BLOB))),0) AS bytes FROM journal`).get();
      const artifactsBudget = this.db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(length(CAST(body AS BLOB))),0) AS bytes FROM artifacts`).get();
      if (Number(budget.n) > MAX_ARCHIVE_ROWS || Number(artifactsBudget.n) > MAX_ARCHIVE_ROWS || Number(budget.bytes) + Number(artifactsBudget.bytes) > MAX_ARCHIVE_BYTES)
        fail("too_large", "Atomic memory archive exceeds its 8 MiB / 16384-row bound; no partial export was made");
      const checked = this.verifyJournal(false);
      const archive = {
        format: "entity-learn.sqlite/v1",
        scope,
        root: checked.root,
        journal: this.db.prepare("SELECT * FROM journal ORDER BY seq").all(),
        artifacts: this.db.prepare("SELECT digest,body FROM artifacts ORDER BY digest").all()
      };
      this.checkArchive(archive, scope);
      return archive;
    });
  }
  checkArchive(value, scope) {
    const archive = object(value, ["format", "scope", "root", "journal", "artifacts"]);
    if (archive.format !== "entity-learn.sqlite/v1") fail("invalid_archive", "Unsupported memory archive format");
    if (archive.scope !== scope) fail("scope_mismatch", "Memory archive belongs to another scope");
    const hash = (value2) => {
      if (typeof value2 !== "string" || !/^[a-f0-9]{64}$/.test(value2)) return fail("invalid_archive", "Invalid archive digest");
      return value2;
    };
    hash(archive.root);
    if (!Array.isArray(archive.journal) || !Array.isArray(archive.artifacts) || archive.journal.length > MAX_ARCHIVE_ROWS || archive.artifacts.length > MAX_ARCHIVE_ROWS)
      fail("invalid_archive", "Invalid or oversized memory archive tables");
    if (Buffer.byteLength(canonical(archive)) > MAX_ARCHIVE_BYTES) fail("too_large", "Atomic memory archive exceeds 8 MiB");
    const needed = /* @__PURE__ */ new Set();
    for (const raw of archive.journal) {
      const row = object(raw, ["seq", "scope", "request_key", "request_digest", "previous", "digest", "body"]);
      number(row.seq, "seq", 1, Number.MAX_SAFE_INTEGER);
      if (row.scope !== scope) fail("scope_mismatch", "Memory archive contains a foreign journal row");
      text(row.request_key, "request_key");
      hash(row.request_digest);
      hash(row.previous);
      hash(row.digest);
      if (typeof row.body !== "string" || Buffer.byteLength(row.body) > MAX_EVENT_BYTES) fail("invalid_archive", "Invalid journal body");
      const event = JSON.parse(row.body);
      if (canonical(event) !== row.body || !Array.isArray(event.observations)) fail("invalid_archive", "Noncanonical journal body");
      for (const observation of event.observations) needed.add(hash(observation.payloadDigest));
      if (event.source) this.checkedSource(event.source);
    }
    const supplied = /* @__PURE__ */ new Set();
    for (const raw of archive.artifacts) {
      const row = object(raw, ["digest", "body"]);
      const id = hash(row.digest);
      if (supplied.has(id) || !needed.has(id) || typeof row.body !== "string") fail("invalid_archive", "Unexpected or duplicate memory artifact");
      const payload = JSON.parse(row.body);
      if (canonical(payload) !== row.body || digest("entity-learn.payload/v1", payload) !== id)
        fail("corrupt_store", "Archive artifact integrity check failed");
      supplied.add(id);
    }
    if (supplied.size !== needed.size) fail("invalid_archive", "Memory archive is missing artifacts");
    return archive;
  }
  /** Empty-only atomic restore retains original citations, request keys, timestamps and chain root. */
  importArchive(scope, value) {
    text(scope, "scope", 256);
    const archive = this.checkArchive(value, scope);
    return this.transaction(() => {
      for (const table of ["journal", "artifacts", "observations", "heads", "sources"])
        if (this.db.prepare(`SELECT 1 AS present FROM ${table} LIMIT 1`).get())
          fail("store_not_empty", "Memory archive import requires an empty destination");
      if (this.hasDerived()) this.db.exec("DELETE FROM derived;");
      for (const row of archive.artifacts)
        this.db.prepare("INSERT INTO artifacts VALUES(?,?)").run(row.digest, row.body);
      for (const row of archive.journal)
        this.db.prepare("INSERT INTO journal VALUES(?,?,?,?,?,?,?)").run(row.seq, row.scope, row.request_key, row.request_digest, row.previous, row.digest, row.body);
      const verified = this.verifyJournal(true);
      if (verified.root !== archive.root) fail("corrupt_store", "Memory archive root mismatch");
      return verified;
    });
  }
  events(scope) {
    return this.db.prepare("SELECT * FROM journal WHERE scope=? ORDER BY seq").all(scope).map((row) => ({
      seq: Number(row.seq),
      previous: String(row.previous),
      digest: String(row.digest),
      event: this.hydrate(JSON.parse(String(row.body)))
    }));
  }
};

// lib/sources.ts
import { createHash as createHash2 } from "node:crypto";
function normalizeSource(source, data) {
  const items = Array.isArray(data) ? data : [data];
  if (items.length > 500) fail("too_large", "A source refresh may admit at most 500 entities");
  const seen = /* @__PURE__ */ new Set();
  return items.map((item) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) fail("schema_drift", "Expected JSON objects, or an array of objects");
    const row = item;
    const find = (explicit, candidates) => {
      if (explicit && !(explicit in row)) fail("schema_drift", `Required source field disappeared: ${explicit}`);
      return explicit ?? candidates.find((k) => row[k] !== void 0 && row[k] !== null);
    };
    const idField = find(source.schema?.id, ["id", "number", "key", "slug", "login"]);
    const titleField = find(source.schema?.title, ["title", "name", "subject", "summary", "text"]);
    if (source.schema?.status) find(source.schema.status, []);
    const idValue = idField ? row[idField] : void 0;
    if (idField && (typeof idValue !== "string" && typeof idValue !== "number")) fail("schema_drift", "Entity identity must be a string or number");
    const localId = idValue === void 0 ? !Array.isArray(data) ? "document" : digest("entity-learn.unkeyed/v1", row) : String(idValue);
    if (!localId.length) fail("schema_drift", "Entity identity cannot be empty");
    const subject = `${source.namespace}/${encodeURIComponent(source.type)}/${encodeURIComponent(localId)}`;
    if (seen.has(subject)) fail("schema_drift", "Duplicate entity identity in one source response");
    seen.add(subject);
    const title = titleField ? row[titleField] : localId;
    if (typeof title !== "string" && typeof title !== "number") fail("schema_drift", "Entity title must be text or a number");
    return {
      subject,
      title: String(title).replace(/[\u0000-\u001f]/g, " ").slice(0, 1e3) || localId,
      type: source.type,
      kind: source.kind ?? (source.format === "text" ? "episode" : "entity"),
      payload: row,
      ttlSeconds: source.ttlSeconds
    };
  });
}
function contractEvidence(line) {
  if (!line || typeof line !== "object" || Array.isArray(line)) return [];
  const row = line;
  if (row.event === "neuron_transaction") {
    if (!Array.isArray(row.rows)) return fail("invalid_evidence", "Malformed Contract transaction");
    return row.rows.flatMap(contractEvidence);
  }
  if (row.event !== "neuron_skill_node_settled") return [];
  if (typeof row.evidence_digest !== "string" || !/^[a-f0-9]{64}$/.test(row.evidence_digest) || row.evidence_payload === void 0)
    return fail("invalid_evidence", "Contract settlement lacks an exact payload digest");
  const bytes = JSON.stringify(row.evidence_payload);
  if (Buffer.byteLength(bytes) > MAX_PAYLOAD_BYTES) fail("too_large", "Contract evidence exceeds 64 KiB");
  const observed = createHash2("sha256").update(bytes).digest("hex");
  if (observed !== row.evidence_digest) fail("invalid_evidence", "Contract evidence digest mismatch");
  const settlementDigest = digest("entity-learn.contract-settlement/v1", row);
  return [{
    data: safePayload(row.evidence_payload),
    evidenceDigest: row.evidence_digest,
    settlementDigest,
    reference: `contract-settlement:${settlementDigest}/evidence:sha256:${row.evidence_digest}`
  }];
}

// lib/recall.ts
function tokenize(text2) {
  return text2.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
}
function values(value) {
  if (value === null) return "";
  if (typeof value !== "object") return String(value);
  return (Array.isArray(value) ? value : Object.values(value)).map(values).join(" ");
}
function rank(observations, search = "") {
  const query = [...new Set(tokenize(search))];
  if (query.length === 0) return observations;
  const docs = observations.map((o) => ({ o, tokens: tokenize([o.subject, o.title, o.type, values(o.payload), ...o.links.map((link) => `${link.subject} ${link.relation}`)].join(" ")) }));
  const avg = docs.reduce((sum, d) => sum + d.tokens.length, 0) / (docs.length || 1) || 1;
  const df = new Map(query.map((q) => [q, docs.filter((d) => d.tokens.includes(q)).length]));
  return docs.map((d) => {
    let score = d.o.subject.toLowerCase() === search.toLowerCase() ? 1e3 : 0;
    for (const q of query) {
      const tf = d.tokens.filter((t) => t === q).length;
      const idf = Math.log(1 + (docs.length - df.get(q) + 0.5) / (df.get(q) + 0.5));
      score += idf * tf * 2.5 / (tf + 1.5 * (0.25 + 0.75 * d.tokens.length / avg));
    }
    return { o: d.o, score };
  }).filter((d) => d.score > 0).sort((a, b) => b.score - a.score || b.o.recordedAt - a.o.recordedAt || a.o.id.localeCompare(b.o.id)).map((d) => d.o);
}
function accessible(memory, observation) {
  const queue = [observation];
  const seen = /* @__PURE__ */ new Set();
  while (queue.length) {
    const o = queue.pop();
    if (seen.has(o.id)) continue;
    seen.add(o.id);
    if (seen.size > 256 || memory.journal.head(memory.scope, o.subject)?.forgotten) return false;
    for (const id of [...o.supports, ...o.dependsOn]) {
      const dependency = memory.journal.observation(memory.scope, id);
      if (!dependency) return false;
      queue.push(dependency);
    }
  }
  return true;
}
function current(memory, o, asOf) {
  const head = asOf === void 0 ? memory.journal.head(memory.scope, o.subject)?.id : memory.journal.candidates(memory.scope, { subject: o.subject, asOf, cap: 1 })[0]?.id;
  if (head !== o.id) return false;
  if (o.producer.sourceId) {
    const source = memory.journal.source(memory.scope, o.producer.sourceId, asOf);
    return source?.lastSuccess === o.producer.reference && source.revision === o.producer.sourceRevision;
  }
  return true;
}
function stale(memory, observation, now, asOf) {
  const queue = [observation];
  const seen = /* @__PURE__ */ new Set();
  while (queue.length) {
    const o = queue.pop();
    if (seen.has(o.id)) continue;
    seen.add(o.id);
    if (seen.size > 256) return true;
    if (o.expiresAt !== null && now >= o.expiresAt || o.validFrom !== null && now < o.validFrom || o.validTo !== null && now >= o.validTo) return true;
    if (o.producer.sourceId) {
      const source = memory.journal.source(memory.scope, o.producer.sourceId, asOf);
      if (!source?.enabled || source.error || !current(memory, o, asOf)) return true;
    }
    for (const id of o.dependsOn) {
      const input = memory.journal.observation(memory.scope, id);
      if (!input || !current(memory, input, asOf)) return true;
      queue.push(input);
    }
  }
  return false;
}
function hit(memory, observation, now, asOf, via) {
  if (!accessible(memory, observation)) return null;
  const source = observation.producer.sourceId ? memory.journal.source(memory.scope, observation.producer.sourceId, asOf) : void 0;
  return {
    observation,
    freshness: stale(memory, observation, now, asOf) ? "stale" : observation.expiresAt === null ? "not-applicable" : "fresh",
    state: asOf !== void 0 ? "historical" : current(memory, observation) ? "current" : "superseded",
    refreshError: source?.error ?? null,
    via
  };
}
function recall(memory, value) {
  const input = recallInput(value);
  const now = input.asOf ?? memory.now();
  const limit = input.limit ?? 10;
  const maxBytes = input.maxBytes ?? 12e3;
  const maxCandidates = input.maxCandidates ?? 2e3;
  const maxNodes = input.maxNodes ?? 32;
  const depth = input.depth ?? 0;
  const reasons = /* @__PURE__ */ new Set();
  const candidates = memory.journal.candidates(memory.scope, { ...input, cap: maxCandidates + 1 });
  if (candidates.length > maxCandidates) {
    candidates.pop();
    reasons.add("candidate_budget");
  }
  const selected = [];
  for (const o of candidates) {
    if (!current(memory, o, input.asOf)) continue;
    const item = hit(memory, o, now, input.asOf, "match");
    if (!item) {
      reasons.add("evidence_unavailable");
      continue;
    }
    if (input.includeStale === false && item.freshness === "stale") {
      reasons.add("stale_excluded");
      continue;
    }
    selected.push(o);
  }
  for (const source of memory.sources().filter((s) => !input.type || s.type === input.type)) {
    const historical = input.asOf === void 0 ? source : memory.journal.source(memory.scope, source.id, input.asOf);
    if (historical && !historical.lastSuccess) reasons.add("unobserved_sources");
    if (historical?.error) reasons.add("source_errors");
    if (historical?.coverage && !historical.coverage.complete) reasons.add("source_partial");
  }
  const ranked = rank(selected, input.search);
  if (ranked.length > limit) reasons.add("result_budget");
  const queue = ranked.slice(0, limit).map((o) => ({ o, depth: 0, via: "match" }));
  const seen = /* @__PURE__ */ new Set();
  const items = [];
  let used = 0;
  let expanded = 0;
  while (queue.length) {
    const node = queue.shift();
    if (seen.has(node.o.id)) continue;
    if (seen.size >= maxNodes) {
      reasons.add("node_budget");
      break;
    }
    seen.add(node.o.id);
    const item = hit(memory, node.o, now, input.asOf, node.via);
    if (!item || input.includeStale === false && item.freshness === "stale") {
      reasons.add("evidence_unavailable");
      continue;
    }
    const bytes = byteLength(item) + 1;
    if (used + bytes > maxBytes - 512) {
      reasons.add("byte_budget");
      continue;
    }
    items.push(item);
    used += bytes;
    if (node.depth > 0) expanded++;
    if (node.depth >= depth) continue;
    for (const [refs, via] of [[node.o.supports, "supports"], [node.o.dependsOn, "depends_on"]]) {
      for (const id of refs) {
        const o = memory.journal.observation(memory.scope, id);
        if (o && (input.asOf === void 0 || o.recordedAt <= input.asOf)) queue.push({ o, depth: node.depth + 1, via });
      }
    }
    for (const link of node.o.links) {
      const o = memory.journal.candidates(memory.scope, { subject: link.subject, ...input.asOf === void 0 ? {} : { asOf: input.asOf }, cap: 1 })[0];
      if (o && current(memory, o, input.asOf)) queue.push({ o, depth: node.depth + 1, via: "related" });
    }
  }
  const result = {
    items,
    coverage: reasons.size ? "partial" : "complete",
    corpus: "recorded-observations",
    reasons: [...reasons].sort(),
    scanned: candidates.length,
    expanded,
    bytes: 0,
    sourceVersion: memory.journal.scopeVersion(memory.scope)
  };
  while (result.bytes !== byteLength(result)) result.bytes = byteLength(result);
  return result;
}

// lib/memory-core.ts
var Memory = class {
  journal;
  scope;
  clock;
  adapters;
  files;
  constructor(options) {
    this.scope = text(options.scope, "scope", 256);
    this.clock = options.clock ?? Date.now;
    this.adapters = Object.assign(/* @__PURE__ */ Object.create(null), options.adapters ?? {});
    this.files = options.files;
    this.journal = new Journal(options.storage);
  }
  close() {
    this.journal.close();
  }
  /** Operator-only migration, including suppressed history. Not a model-facing recall operation. */
  exportArchive() {
    return this.journal.exportArchive(this.scope);
  }
  importArchive(value) {
    return this.journal.importArchive(this.scope, value);
  }
  now() {
    return number(this.clock(), "clock", 0, 864e13);
  }
  base(key, fingerprint, operation, at) {
    return { version: 1, scope: this.scope, key, requestDigest: fingerprint, recordedAt: at, operation, observations: [] };
  }
  writeOptions(options) {
    text(options.key, "key", 512);
    if (!options.producer || !["user", "agent", "tool", "file", "contract", "legacy"].includes(options.producer.kind)) fail("invalid_input", "A host-assigned producer is required");
    text(options.producer.reference, "producer.reference", 2048);
    assertNoSecrets(options.producer);
    return clone(options);
  }
  observation(input, producer, at) {
    const observedAt = input.observedAt ?? at;
    if (observedAt > at) fail("invalid_input", "Observation time cannot be in the future");
    const head = this.journal.head(this.scope, input.subject);
    if (head?.forgotten) fail("forgotten", "This subject is suppressed; refresh and replay cannot restore it");
    if (head?.id !== input.supersedes) fail("head_conflict", "Correction requires the exact current supersedes reference");
    const refs = [.../* @__PURE__ */ new Set([...input.supports ?? [], ...input.dependsOn ?? []])];
    for (const id of refs) {
      const parent = this.journal.observation(this.scope, id);
      if (!parent) return fail("evidence_unavailable", "Evidence is unavailable in this scope");
      if (parent.recordedAt > at) fail("invalid_input", "Evidence cannot come from the future");
    }
    const content = {
      payloadDigest: digest("entity-learn.payload/v1", input.payload),
      scope: this.scope,
      subject: input.subject,
      title: input.title,
      type: input.type,
      kind: input.kind ?? "fact",
      payload: input.payload,
      producer,
      observedAt,
      recordedAt: at,
      expiresAt: input.ttlSeconds === void 0 ? null : observedAt + input.ttlSeconds * 1e3,
      validFrom: input.validFrom ?? null,
      validTo: input.validTo ?? null,
      supersedes: input.supersedes ?? null,
      supports: [...new Set(input.supports ?? [])],
      dependsOn: [...new Set(input.dependsOn ?? [])],
      links: input.links ?? []
    };
    const observation = { id: observationId(content), ...content };
    if (!accessible(this, observation)) fail("evidence_unavailable", "Evidence is unavailable or its closure exceeds 256 observations");
    return observation;
  }
  remember(value, options) {
    const input = rememberInput(value);
    const opts = this.writeOptions(options);
    if (opts.producer.sourceId !== void 0) fail("invalid_input", "Source-bound observations must use refresh");
    const event = this.journal.commit(this.scope, opts.key, { operation: "remember", input, producer: opts.producer }, (fingerprint) => {
      const at = this.now();
      return { ...this.base(opts.key, fingerprint, "remember", at), observations: [this.observation(input, opts.producer, at)] };
    });
    const saved = event.observations[0];
    const admitted = this.get(saved.id);
    if (!admitted) return fail("forgotten", "The original write or its supporting evidence was subsequently forgotten");
    return admitted.observation;
  }
  forget(subject, expected, key) {
    text(subject, "subject");
    receipt(expected);
    text(key, "key");
    this.journal.commit(this.scope, key, { operation: "forget", subject, expected }, (fingerprint) => {
      const head = this.journal.head(this.scope, subject);
      if (!head || head.id !== expected) fail("head_conflict", "Forget requires the exact current observation");
      return { ...this.base(key, fingerprint, "forget", this.now()), subject };
    });
    return { subject, forgotten: true, erased: false };
  }
  get(id) {
    receipt(id);
    return this.journal.read(() => {
      const observation = this.journal.observation(this.scope, id);
      return observation ? hit(this, observation, this.now(), void 0, "match") : null;
    });
  }
  history(subject, limit = 20) {
    text(subject, "subject");
    number(limit, "limit", 1, 100);
    return this.journal.read(() => this.journal.history(this.scope, subject, limit).flatMap((o) => {
      const item = hit(this, o, this.now(), void 0, "match");
      return item ? [item] : [];
    }));
  }
  recall(input = {}) {
    return this.journal.read(() => recall(this, input));
  }
  /** Bounded current-record keyset page. No execution, embeddings, or recency cutoff. */
  scan(input = {}) {
    object(input, ["after", "limit", "type", "kind"]);
    const limit = number(input.limit ?? 16, "limit", 1, 128);
    if (input.after !== void 0) receipt(input.after);
    if (input.type !== void 0) text(input.type, "type", 80);
    if (input.kind !== void 0 && !["fact", "episode", "skill", "entity"].includes(input.kind)) fail("invalid_input", "Unknown memory kind");
    return this.journal.read(() => {
      const rows = this.journal.page(this.scope, { ...input, limit: limit + 1 });
      const more = rows.length > limit;
      if (more) rows.pop();
      const reasons = /* @__PURE__ */ new Set([...more ? ["page_limit"] : [], ...input.after ? ["page_window"] : []]);
      const now = this.now();
      const items = rows.flatMap((o) => {
        const item = hit(this, o, now, void 0, "match");
        if (!item) {
          reasons.add("evidence_unavailable");
          return [];
        }
        return item.state === "current" ? [item] : [];
      });
      return {
        items,
        nextAfter: more ? rows.at(-1).id : null,
        scanned: rows.length,
        sourceVersion: this.journal.scopeVersion(this.scope),
        coverage: reasons.size ? "partial" : "complete",
        reasons: [...reasons]
      };
    });
  }
  sources() {
    return this.journal.sources(this.scope);
  }
  registerSource(value, key) {
    const input = sourceInput(value);
    text(key, "key");
    if (input.resolver === "file") {
      if (!this.files) fail("adapter_unavailable", "The host has not mounted file sources");
      input.locator = this.files.canonicalPath(input.locator);
    }
    const revision = digest("entity-learn.source/v1", input);
    const event = this.journal.commit(this.scope, key, { operation: "register", input }, (fingerprint) => {
      const prior = this.journal.source(this.scope, input.id);
      const source = prior?.revision === revision ? prior : { ...input, revision, enabled: false, lastSuccess: null, lastAttemptAt: null, error: null, failures: 0 };
      return { ...this.base(key, fingerprint, "source", this.now()), source };
    });
    return clone(event.source);
  }
  approveSource(id, revision, enabled, key) {
    text(id, "source");
    text(revision, "revision");
    text(key, "key");
    if (typeof enabled !== "boolean") fail("invalid_input", "enabled must be boolean");
    return clone(this.journal.commit(this.scope, key, { operation: "approve", id, revision, enabled }, (fingerprint) => {
      const source = this.journal.source(this.scope, id);
      if (!source || source.revision !== revision) return fail("source_changed", "Approval must pin the current source revision");
      return { ...this.base(key, fingerprint, "source", this.now()), source: { ...source, enabled, failures: 0, error: null } };
    }).source);
  }
  async refresh(id, options) {
    text(id, "source");
    text(options.key, "key");
    const timeoutMs = number(options.timeoutMs ?? 1e4, "timeoutMs", 1, 3e4);
    const maxBytes = number(options.maxBytes ?? MAX_PAYLOAD_BYTES, "maxBytes", 1, MAX_PAYLOAD_BYTES);
    const source = this.journal.source(this.scope, id);
    if (!source) return fail("source_unavailable", "Source is not registered in this scope");
    const request = { operation: "refresh", id, revision: source.revision, timeoutMs, maxBytes };
    const fingerprint = digest("entity-learn.request/v1", request);
    const prior = this.journal.prior(this.scope, options.key, fingerprint);
    if (prior) return this.refreshResult(prior);
    if (!source.enabled) fail("source_disabled", "Source must be explicitly approved before refresh");
    const controller = new AbortController();
    let timer;
    try {
      const runner = source.resolver === "file" ? this.files && (() => this.files.read(source, maxBytes)) : this.adapters[source.locator];
      if (!runner) fail("adapter_unavailable", "The host has not mounted this source adapter");
      const result = await Promise.race([
        Promise.resolve().then(() => runner(clone(source), { signal: controller.signal, maxBytes })),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new MemoryError("timeout", "Source refresh deadline exceeded"));
          }, timeoutMs);
        })
      ]);
      if (Buffer.byteLength(canonical(result.data)) > maxBytes) fail("too_large", "Source exceeded its response budget");
      assertNoSecrets(result.data);
      const inputs = normalizeSource(source, result.data);
      const coverage = sourceCoverage(result.coverage ?? { complete: true, reasons: [] });
      const event = this.journal.commit(this.scope, options.key, request, (hash) => {
        this.requireUnchangedSource(source);
        const at = this.now();
        const batch = `source:${source.id}:${digest("entity-learn.batch/v1", { request: hash, key: options.key })}`;
        const producer = {
          kind: source.resolver === "file" ? "file" : "tool",
          reference: batch,
          sourceId: source.id,
          sourceRevision: source.revision
        };
        if (result.producer) {
          this.writeOptions({ key: options.key, producer: result.producer });
          producer.kind = result.producer.kind;
          producer.evidenceReference = result.producer.reference;
        }
        const observations = inputs.filter((i) => !this.journal.head(this.scope, i.subject)?.forgotten).map((i) => {
          const head = this.journal.head(this.scope, i.subject);
          if (head) {
            const existing = this.journal.observation(this.scope, head.id);
            if (existing.producer.sourceId !== source.id) fail("identity_conflict", "Source namespace overlaps a different producer");
          }
          const input = { ...i, ...result.links?.[i.subject] ? { links: result.links[i.subject] } : {}, ...head ? { supersedes: head.id } : {}, ...result.observedAt === void 0 ? {} : { observedAt: result.observedAt } };
          return this.observation(rememberInput(input), producer, at);
        });
        return {
          ...this.base(options.key, hash, "refresh", at),
          observations,
          source: { ...source, lastSuccess: batch, lastAttemptAt: at, error: null, failures: 0, coverage }
        };
      });
      return this.refreshResult(event);
    } catch (error) {
      const code = error instanceof MemoryError ? error.code : "source_failed";
      if (["source_changed", "idempotency_conflict"].includes(code)) throw error;
      const event = this.journal.commit(this.scope, options.key, request, (hash) => {
        this.requireUnchangedSource(source);
        const failures = source.failures + 1;
        return {
          ...this.base(options.key, hash, "failure", this.now()),
          source: { ...source, lastAttemptAt: this.now(), error: code, failures, enabled: failures < 3 }
        };
      });
      return this.refreshResult(event);
    } finally {
      if (timer) clearTimeout(timer);
      controller.abort();
    }
  }
  refreshResult(event) {
    return {
      observations: event.observations.map((o) => o.id),
      error: event.source?.error ?? null,
      coverage: event.operation === "failure" ? { complete: false, reasons: ["source_error"] } : event.source?.coverage ?? { complete: true, reasons: [] }
    };
  }
  requireUnchangedSource(source) {
    const current2 = this.journal.source(this.scope, source.id);
    if (!current2 || !current2.enabled || canonical(current2) !== canonical(source))
      fail("source_changed", "Source changed while the refresh was running; retry with a new key");
  }
  rebuild() {
    return this.journal.rebuild();
  }
};

// lib/storage-node.ts
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
function nodeStorage(path, options = {}) {
  if (!options.readonly && path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 448 });
  const db = new DatabaseSync(path, { readOnly: options.readonly ?? false });
  try {
    if (!options.readonly) {
      if (path !== ":memory:") chmodSync(path, 384);
      db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    }
  } catch (error) {
    db.close();
    throw error;
  }
  const transaction = (begin, run) => {
    db.exec(begin);
    try {
      const result = run();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  return {
    exec: (sql) => db.exec(sql),
    prepare: (sql) => db.prepare(sql),
    transaction: (run) => transaction("BEGIN IMMEDIATE", run),
    read: (run) => transaction("BEGIN", run),
    close: () => db.close()
  };
}

// lib/memory.ts
var Memory2 = class extends Memory {
  constructor(options) {
    text(options.scope, "scope", 256);
    const storage = nodeStorage(options.path);
    try {
      super({ ...options, storage, files: { canonicalPath: realpathSync, read: readFileSource } });
    } catch (error) {
      storage.close();
      throw error;
    }
  }
};

// lib/embeddings.ts
var GEMINI_EMBEDDING_2 = Object.freeze({ model: "google/gemini-embedding-2", dimensions: 3072, promptUsdPerMillion: 0.2 });

// lib/imports.ts
function importContract(memory, value) {
  const evidence = contractEvidence(value);
  if (evidence.length === 0) fail("invalid_evidence", "No supported Contract evidence settlement found");
  const imported = evidence.map((item) => memory.remember({
    subject: `contract/settlement/${item.settlementDigest}`,
    title: `Contract evidence ${item.evidenceDigest.slice(0, 12)}`,
    type: "contract_evidence",
    kind: "episode",
    payload: item.data
  }, { key: `contract-import:${item.settlementDigest}`, producer: { kind: "contract", reference: item.reference } }).id);
  return { imported };
}
function importLegacy(memory, value) {
  if (!value || typeof value !== "object") fail("invalid_input", "Expected a v1 pointer store");
  const store = value;
  if (store.version !== 1 || !Array.isArray(store.pointers) || !store.cache || typeof store.cache !== "object") fail("invalid_input", "Expected a v1 pointer store");
  const cache = store.cache;
  const imported = [];
  let skipped = 0;
  for (const entry of store.pointers) {
    const id = text(entry.id, "pointer id", 160);
    const cached = Object.hasOwn(cache, id) ? cache[id] : void 0;
    if (!cached) {
      skipped++;
      continue;
    }
    const observedAt = Date.parse(cached.fetched_at);
    if (!Number.isFinite(observedAt) || observedAt > memory.now()) fail("invalid_input", "Legacy cache has an invalid timestamp");
    const source = {
      id,
      namespace: `legacy/${encodeURIComponent(id)}`,
      type: text(entry.entity_type, "entity_type", 80),
      resolver: "adapter",
      locator: "legacy-disabled",
      format: "json",
      ttlSeconds: 0,
      schema: { ...typeof entry.id_field === "string" ? { id: entry.id_field } : {}, ...typeof entry.title_field === "string" ? { title: entry.title_field } : {} },
      revision: "legacy",
      enabled: false,
      lastSuccess: null,
      lastAttemptAt: null,
      error: null,
      failures: 0
    };
    const data = safePayload(cached.data);
    const items = entry.result_shape === "object_of_objects" && data && typeof data === "object" && !Array.isArray(data) ? Object.entries(data).flatMap(([key, payload]) => normalizeSource({ ...source, schema: { title: source.schema?.title } }, [payload]).map((item) => ({
      ...item,
      subject: `${source.namespace}/${encodeURIComponent(source.type)}/${encodeURIComponent(key)}`
    }))) : normalizeSource(source, data);
    for (const item of items) {
      const record = { ...item, observedAt, ttlSeconds: 0 };
      const key = `legacy:${digest("entity-learn.legacy/v1", { id, record })}`;
      const o = memory.remember(record, { key, producer: { kind: "legacy", reference: `legacy-pointer:${id}` } });
      imported.push(o.id);
    }
  }
  return { imported, skipped };
}

// lib/cli.ts
var HELP = `entity-learn \u2014 cited memory, not an executable command database

  remember '<JSON>' [--key KEY]           Record a fact/episode/skill; corrections need supersedes
  query [--search TEXT] [--subject ID]    Recall ONLY; no source calls
        [--type TYPE] [--kind KIND] [--as-of ISO]
        [--limit N] [--max-bytes N] [--max-candidates N] [--max-nodes N] [--depth N] [--fresh-only]
  get OBSERVATION                       Read pinned bytes; never refresh
  history SUBJECT [--limit N]           Inspect prior revisions
  forget SUBJECT --expected OBSERVATION Suppress, not physically erase
  learn --file PATH --id ID --namespace NS --type TYPE [--format json|jsonl|text] [--ttl N]
                                        Register a DISABLED source; executes nothing
  approve SOURCE --revision HASH        Grant refresh for an exact source revision
  disable SOURCE --revision HASH        Remove the grant
  refresh SOURCE [--timeout-ms N]        Explicitly obtain an observation; bounded, no shell
  sources | pointers | types            Inspect scoped catalog
  import-v1 --file PATH                 Import cached data only; legacy commands are discarded
  import-contract --file PATH           Import digest-checked Contract evidence, not signed truth
  rebuild                              Verify journal chain and rebuild read projections

Global: --db PATH (default ~/.agent-org/memory.sqlite), --scope NAME (default local), --key KEY.
Returns JSON. A failed refresh exits nonzero and preserves labeled prior observations.
Shell learning, implicit refresh, automatic bootstrap replay, and the old HUD are not v0.2 APIs.
`;
async function main(args) {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    process.stdout.write(HELP);
    return;
  }
  const command = args.shift();
  const positional = [];
  const flags = /* @__PURE__ */ Object.create(null);
  const switches = /* @__PURE__ */ new Set(["fresh-only", "related"]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (name in flags) throw new MemoryError("invalid_input", `Duplicate flag: --${name}`);
    if (switches.has(name)) flags[name] = true;
    else {
      const next = args[++i];
      if (next === void 0 || next.startsWith("--")) throw new MemoryError("invalid_input", `Missing value for --${name}`);
      flags[name] = next;
    }
  }
  const options = {
    remember: [],
    query: ["search", "subject", "type", "kind", "as-of", "limit", "max-bytes", "max-candidates", "max-nodes", "depth", "fresh-only", "related"],
    recall: ["search", "subject", "type", "kind", "as-of", "limit", "max-bytes", "max-candidates", "max-nodes", "depth", "fresh-only", "related"],
    get: [],
    history: ["limit"],
    forget: ["expected"],
    learn: ["file", "id", "namespace", "type", "format", "ttl", "id-field", "title-field"],
    approve: ["revision"],
    disable: ["revision"],
    refresh: ["timeout-ms", "max-bytes"],
    sources: [],
    pointers: [],
    types: [],
    "import-v1": ["file"],
    "import-contract": ["file"],
    rebuild: []
  };
  if (!Object.hasOwn(options, command)) throw new MemoryError("invalid_input", `Unknown command: ${command}. Use --help.`);
  for (const key2 of Object.keys(flags)) if (!["db", "scope", "key", ...options[command]].includes(key2))
    throw new MemoryError("invalid_input", `Unknown flag for ${command}: --${key2}`);
  const required = (name) => {
    if (typeof flags[name] !== "string") throw new MemoryError("invalid_input", `--${name} is required`);
    return flags[name];
  };
  const argument = () => {
    if (positional.length !== 1) throw new MemoryError("invalid_input", `${command} requires exactly one argument`);
    return positional[0];
  };
  const numeric = (name, defaultValue) => flags[name] === void 0 ? defaultValue : Number(flags[name]);
  const file = async () => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readBoundedFile(required("file"), 8 * 1024 * 1024)));
  if (["sources", "pointers", "types", "import-v1", "import-contract", "rebuild"].includes(command) && positional.length)
    throw new MemoryError("invalid_input", `${command} takes no positional arguments`);
  const memory = new Memory2({
    path: String(flags.db ?? process.env.ENTITY_MEMORY_DB ?? join(homedir(), ".agent-org", "memory.sqlite")),
    scope: String(flags.scope ?? process.env.ENTITY_MEMORY_SCOPE ?? "local")
  });
  const key = String(flags.key ?? randomUUID());
  let result;
  try {
    switch (command) {
      case "remember":
        result = memory.remember(JSON.parse(argument()), { key, producer: { kind: "tool", reference: `local-cli:${key}` } });
        break;
      case "get":
        result = memory.get(argument());
        break;
      case "history":
        result = memory.history(argument(), numeric("limit", 20));
        break;
      case "forget":
        result = memory.forget(argument(), required("expected"), key);
        break;
      case "query":
      case "recall": {
        if (positional.length) throw new MemoryError("invalid_input", "Use --search TEXT, not a positional search");
        const input = {};
        for (const name of ["search", "subject", "type", "kind"]) if (flags[name] !== void 0) input[name] = flags[name];
        for (const [flag, name] of [["limit", "limit"], ["max-bytes", "maxBytes"], ["max-candidates", "maxCandidates"], ["max-nodes", "maxNodes"], ["depth", "depth"]])
          if (flags[flag] !== void 0) input[name] = Number(flags[flag]);
        if (flags["as-of"] !== void 0) input.asOf = Date.parse(required("as-of"));
        if (flags["fresh-only"]) input.includeStale = false;
        if (flags.related) input.depth = input.depth ?? 1;
        result = memory.recall(input);
        break;
      }
      case "learn": {
        if (positional.length) throw new MemoryError("unsafe_recipe", "Shell commands are no longer learned or replayed. Use --file or a host-owned adapter.");
        result = memory.registerSource({
          id: required("id"),
          namespace: required("namespace"),
          type: required("type"),
          resolver: "file",
          locator: required("file"),
          format: String(flags.format ?? "json"),
          ttlSeconds: numeric("ttl", 300),
          schema: { ...flags["id-field"] ? { id: required("id-field") } : {}, ...flags["title-field"] ? { title: required("title-field") } : {} }
        }, key);
        break;
      }
      case "approve":
      case "disable":
        result = memory.approveSource(argument(), required("revision"), command === "approve", key);
        break;
      case "refresh": {
        const refreshed = await memory.refresh(argument(), { key, timeoutMs: numeric("timeout-ms", 1e4), maxBytes: numeric("max-bytes", 65536) });
        result = refreshed;
        if (refreshed.error) process.exitCode = 1;
        break;
      }
      case "sources":
      case "pointers":
        result = memory.sources();
        break;
      case "types": {
        const projection = memory.recall({ limit: 100, maxCandidates: 1e4, maxBytes: 262144 });
        result = { types: [...new Set(projection.items.map((i) => i.observation.type))], coverage: projection.coverage, reasons: projection.reasons };
        break;
      }
      case "import-v1":
        result = importLegacy(memory, await file());
        break;
      case "import-contract":
        result = importContract(memory, await file());
        break;
      case "rebuild":
        result = memory.rebuild();
        break;
    }
    process.stdout.write(`${JSON.stringify(result)}
`);
  } finally {
    memory.close();
  }
}
main(process.argv.slice(2)).catch((error) => {
  const code = error instanceof MemoryError ? error.code : "operation_failed";
  const message = error instanceof MemoryError ? error.message : "Operation failed. Check input JSON, file access, and the memory database.";
  process.stderr.write(`${JSON.stringify({ error: { code, message } })}
`);
  process.exitCode = 1;
});
