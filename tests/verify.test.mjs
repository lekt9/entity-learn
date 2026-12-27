import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const bin = fileURLToPath(new URL("../bin/entity-learn.mjs", import.meta.url));
const route = { scope: "demo", contract: "delivery/v1" };
const frame = (name, sent, received, ok) => ({
  id: name, values: { sent, received, ran: true },
  receipt: { id: name + "-receipt", by: "inspector", ok },
});
const batch = (at, cases) => ({ at, producer: "sender", cases });
const training = batch(1, [frame("a", "red", "red", true), frame("b", "red", "blue", false)]);
const challenge = batch(2, [frame("c", "gold", "gold", true), frame("d", "gold", "red", false)]);
const probe = { ...route, values: { sent: "green", received: "blue", ran: true } };
const input = { ...route, batches: [training, challenge], probe };

function cli(packet, args = ["verify"]) {
  return spawnSync(process.execPath, [bin, ...args], {
    encoding: "utf8", input: JSON.stringify(packet), timeout: 5000,
  });
}

function verify(packet) {
  const result = cli(packet);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout, "verify should report a decision");
  return JSON.parse(result.stdout);
}

test("a successful operation with a wrong readback contradicts the learned check", () => {
  const result = verify(input);
  assert.equal(result.state, "validated");
  assert.deepEqual(result.rule, [{ op: "eq", left: "received", right: "sent", type: "string" }]);
  assert.equal(result.verdict, "contradicted");
  assert.equal(verify({ ...input, probe: { ...probe, values: { sent: 0, received: 0 } } }).verdict, "unknown");
  assert.equal(verify({ ...input, probe: { ...probe, values: { sent: "Z", received: "Z" } } }).verdict, "supported");
});

const obs = (id, values, ok) => ({ id, values, receipt: { id: id + "-review", by: "audit", ok } });
const packet = (...batches) => ({ ...input, batches });

test("does not count copied rows with different ids as a successful later test", () => {
  const copies = batch(2, [frame("c", "red", "red", true), frame("d", "red", "blue", false)]);
  const result = verify(packet(training, copies));
  assert.equal(result.state, "draft");
  assert.equal(result.verdict, "unknown");
});

test("withholds a check when competing explanations fit, then waits after resolving a tie", () => {
  const reading = (at, a, b) => batch(at, [a, a + 1, a + 2].map((x, i) =>
    obs(`${at}-${i}`, { x, a, b }, i === 0)));
  const tie = reading(1, 42, 42), split = reading(2, 20, 22), later = reading(3, 12, 13);
  assert.equal(verify(packet(tie)).reason, "ambiguous");
  const result = verify(packet(tie, split));
  assert.equal(result.state, "draft");
  assert.equal(result.trainedThrough, 2);
  assert.equal(verify(packet(tie, split, later)).state, "validated");
});

test("a second correction adds a clause but cannot validate its own replacement", () => {
  const first = batch(1, [obs("a", { p: true, q: true, trial: 1 }, true),
    obs("b", { p: false, q: true, trial: 1 }, false)]);
  const later = batch(2, [obs("c", { p: true, q: true, trial: 2 }, true),
    obs("d", { p: false, q: true, trial: 2 }, false)]);
  const correction = batch(3, [obs("e", { p: true, q: false, trial: 3 }, false)]);
  const check = (...batches) => verify({ ...packet(...batches), probe: { ...route, values: { p: true, q: false } } });
  assert.equal(check(first, later).verdict, "supported");
  const next = check(first, later, correction);
  assert.deepEqual(next.retired, ["e"]);
  assert.equal(next.state, "draft");
  assert.equal(next.verdict, "unknown");
  const partial = batch(4, [obs("f", { p: true, q: true, trial: 4 }, true),
    obs("g", { p: false, q: true, trial: 4 }, false)]);
  assert.equal(check(first, later, correction, partial).state, "draft");
  const last = batch(5, [obs("h", { p: true, q: false, trial: 5 }, false)]);
  const confirmed = check(first, later, correction, partial, last);
  assert.equal(confirmed.verdict, "contradicted");
  assert.deepEqual(confirmed.witnesses, ["g", "h"]);
  assert.equal(confirmed.positiveCase, "f");
});

test("missing evidence, route changes and contract changes abstain", () => {
  for (const change of [{ values: { sent: "green" } }, { scope: "elsewhere" }, { contract: "delivery/v2" }]) {
    assert.equal(verify({ ...input, probe: { ...probe, ...change } }).verdict, "unknown");
  }
  const missing = batch(3, [obs("e", {}, false)]);
  assert.equal(verify(packet(training, challenge, missing)).verdict, "unknown");
});

test("rejects ambiguous labels, duplicate receipts, bad batches and non-scalar fields", () => {
  for (const change of [
    p => p.batches.reverse(),
    p => p.batches[0].cases[0].receipt.by = "sender",
    p => p.batches[0].cases[0].receipt.ok = "false",
    p => p.probe.receipt = { ok: true },
    p => p.batches[0].scope = "another",
    p => p.batches[1].cases[0].receipt.id = "b-receipt",
    p => p.batches[0].cases[1].id = "a",
    p => p.probe.values.sent = {},
    p => p.probe.values = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [i, true])),
    p => p.probe.values.sent = Number.MAX_SAFE_INTEGER + 1,
  ]) {
    const data = structuredClone(input);
    change(data);
    const result = cli(data);
    assert.equal(result.status, 1, String(change));
    assert.equal(result.stdout, "");
  }
});

test("a stale probe cannot influence what is learned", () => {
  const { probe: _, ...without } = input;
  const result = verify(without);
  assert.equal(result.state, "validated");
  assert.equal(result.verdict, "unknown");
  assert.deepEqual(result.rule, verify(input).rule);
  assert.equal(verify(packet(batch(1, [obs("single", { success: true }, true)]))).state, "deferred");
});

test("verification runs without the pointer store and rejects invalid input without echoing it", () => {
  const home = mkdtempSync(join(tmpdir(), "verify-test-"));
  try {
    const dir = join(home, ".agent-org");
    mkdirSync(dir);
    writeFileSync(join(dir, "pointers.json"), "unreadable as JSON");
    const run = data => spawnSync(process.execPath, [bin, "verify"], {
      cwd: home, env: { HOME: home, USERPROFILE: home }, input: data, timeout: 5000, encoding: "utf8",
    });
    const normal = run(JSON.stringify(input));
    assert.equal(normal.status, 0);
    assert.equal(JSON.parse(normal.stdout).verdict, "contradicted");
    for (const payload of ["{example-private", "example-private".repeat(18000)]) {
      const result = run(payload);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.doesNotMatch(result.stderr, /example-private/);
    }
    assert.deepEqual(readdirSync(dir), ["pointers.json"]);
    assert.equal(readFileSync(join(dir, "pointers.json"), "utf8"), "unreadable as JSON");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("contradictory observations point to the pair that needs a new measurement", () => {
  const conflict = obs("conflict", { ran: true, received: "red", sent: "red" }, false);
  const result = verify(packet(training, challenge, batch(3, [conflict])));
  assert.equal(result.state, "deferred");
  assert.equal(result.reason, "indistinguishable");
  assert.deepEqual(result.conflict, ["a", "conflict"]);
  assert.deepEqual(result.retired, ["conflict"]);
});

test("independent traces teach order and continuity without prescribing the step names", () => {
  function group(at, token) {
    const row = (id, steps, contexts, ok) => obs(at + id, { steps, contexts }, ok);
    const steady = [token, token, token];
    const normal = ["one", "two", "three"];
    return batch(at, [
      row("a", normal, steady, true),
      row("b", ["two", "one", "three"], steady, false),
      row("c", normal, [token, "other", token], false),
    ]);
  }
  const entire = packet(group(1, "first"), group(2, "second"));
  const score = (steps, contexts = ["third", "third"]) => verify({ ...entire, probe: { ...route, values: { steps, contexts } } });
  assert.equal(score(["one", "middle", "two"]).verdict, "supported");
  assert.equal(score(["two", "one"]).verdict, "contradicted");
  assert.equal(score(["one", "two"], ["x", "y", "x"]).verdict, "contradicted");
  assert.equal(score(["one", "two"], ["only"]).verdict, "unknown");
  assert.equal(score(["one", "two", "one"]).verdict, "unknown");
  assert.equal(score(["two"]).verdict, "contradicted");
  assert.equal(score(["two", "two"]).verdict, "contradicted");
  assert.equal(score(["one", "one"]).verdict, "contradicted");
  entire.batches.push(batch(3, [
    obs("missing", { steps: ["two", "two"], contexts: ["next", "next"] }, false),
  ]));
  assert.equal(score(["one", "two"]).state, "validated");
});

test("never turn a decimal that rounds to an integer into a successful check", () => {
  const data = structuredClone(input);
  data.probe = { ...route, values: { sent: 3, received: 3 } };
  for (const b of data.batches) for (const row of b.cases) {
    const code = { red: 1, blue: 2, gold: 4 };
    row.values.sent = code[row.values.sent];
    row.values.received = code[row.values.received];
  }
  assert.equal(verify(data).verdict, "supported");
  const raw = JSON.stringify(data).replace('"received":3', '"received":3.0000000000000001');
  const result = spawnSync(process.execPath, [bin, "verify"], { input: raw, encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
});

test("proposes unlabelled edits that a validated rule would still accept", () => {
  const data = structuredClone(input);
  data.probe = { ...route, values: { sent: "ok", received: "ok", steps: ["one", "two"] }, challenge: "steps" };
  const result = verify(data);
  assert.equal(result.verdict, "supported");
  assert.deepEqual(result.challenges, [{ drop: 0 }, { swap: [0,1] }, { drop: 1 }]);
  data.probe.values.received = "other";
  assert.equal(verify(data).challenges, undefined);
  data.probe.values.received = "ok";
  data.batches.pop();
  assert.equal(verify(data).challenges, undefined);
});

test("a missing receipt, duplicate times or a malformed trace cannot validate", () => {
  for (const change of [
    p => delete p.batches[0].cases[0].receipt,
    p => p.batches[1].at = 1,
    p => p.probe.values.steps = [null],
    p => p.probe.values.steps = Array(17).fill("step"),
    p => p.probe.challenge = "sent",
    p => p.probe.values.steps = ["", "step"],
  ]) {
    const data = structuredClone(input);
    change(data);
    assert.equal(cli(data).status, 1, String(change));
  }
});

test("distinct witnesses for many independent requirements fit within the budget", () => {
  function group(at) {
    const values = Object.fromEntries(Array.from({ length: 17 }, (_, i) => ["field" + i, true]));
    return batch(at, [obs("good" + at, { ...values, at }, true), ...Object.keys(values).map(key =>
      obs(key + "-" + at, { ...values, [key]: false, at }, false))]);
  }
  const result = verify(packet(group(1), group(2)));
  assert.equal(result.state, "validated", result.reason);
  assert.equal(result.rule.length, 17);
});

test("the packaged example generates a new test, withdraws the rule and verifies the repair", () => {
  const request = JSON.parse(readFileSync(new URL("../examples/verify.json", import.meta.url), "utf8"));
  const prior = verify(request);
  assert.equal(prior.verdict, "supported");
  const drop = prior.challenges.find(edit => "drop" in edit);
  assert.deepEqual(drop, { drop: 1 });
  const { values } = request.probe;
  const altered = { ...values, steps: values.steps.filter((_, i) => i !== drop.drop) };
  assert.equal(verify({ ...request, probe: { ...route, values: altered } }).verdict, "supported");
  request.batches.push(batch(3, [obs("found", altered, false)]));
  const conflict = verify(request);
  assert.equal(conflict.state, "draft");
  assert.deepEqual(conflict.retired, ["found"]);
  assert.equal(conflict.verdict, "unknown");
  const fresh = { request: "stone", result: "stone", steps: ["weigh", "scan", "send"] };
  request.batches.push(batch(4, [
    obs("verified", fresh, true),
    obs("wrong", { ...fresh, result: "cloth" }, false),
    obs("missed", { ...fresh, steps: ["scan", "send"] }, false),
    obs("reversed", { ...fresh, steps: ["weigh", "send", "scan"] }, false),
  ]));
  request.probe.values = altered;
  const repaired = verify(request);
  assert.equal(repaired.state, "validated");
  assert.equal(repaired.verdict, "contradicted");
  assert.deepEqual(repaired.failed, [{ op: "contains", field: "steps", step: "weigh" }]);
});

test("rejects conflicting duplicate JSON keys, including escaped spellings", () => {
  const raw = JSON.stringify(input);
  for (const changed of [
    raw.replace('"scope":"demo"', '"scope":"different","scope":"demo"'),
    raw.replace('"ok":true', '"ok":false,"ok":true'),
    raw.replace('"ok":true', '"o\\u006b":false,"ok":true'),
  ]) {
    const result = spawnSync(process.execPath, [bin, "verify"], { input: changed, encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
  }
  const tricky = 'quote" : "nested": 3.0 : x1e1 : ' + String.fromCharCode(92);
  assert.equal(verify({ ...input, probe: { ...route, values: { sent: tricky, received: tricky } } }).verdict, "supported");
});
