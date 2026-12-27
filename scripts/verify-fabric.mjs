import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const keep = process.argv[2];
const dir = keep ? resolve(keep) : mkdtempSync(join(tmpdir(), "entity-verify-"));
if (keep) mkdirSync(dir, { mode: 0o700 });
const database = join(dir, "fabric.sqlite");
const env = { ...process.env, FABRIC_DB: database };
const read = file => JSON.parse(readFileSync(file, "utf8"));
const run = (command, args, input) => execFileSync(command, args, { cwd: dir, input, env, encoding: "utf8", timeout: 20000 });
const fabric = (...args) => JSON.parse(run("fabric", args));
const cli = packet => run(process.execPath, [join(root, "bin/entity-learn.mjs"), "verify"], JSON.stringify(packet)).trim();

function install() {
  const source = readFileSync(join(root, "lib/verification.ts"));
  const sha = createHash("sha256").update(source).digest("hex");
  const file = join(dir, "verification-" + sha + ".ts");
  writeFileSync(file, source, { mode: 0o400 });
  const name = "entity.verify";
  const { providerPath } = fabric("scaffold", "ts", file, "--out", join(dir, "providers"), "--service", "evidence");
  const provider = read(providerPath);
  assert.equal(provider.transport.sandbox, "readonly");
  assert.deepEqual(provider.operations, [{ name: "verify", inputs: ["Text"], output: "Text", effect: "read" }]);
  const { digest } = fabric("bind", "describe", providerPath, "verify", name);
  const checks = join(dir, "checks.json");
  const positive = read(join(root, "examples/verify.json"));
  const negative = structuredClone(positive);
  negative.probe.values.result = "wrong";
  const cases = [positive, negative].map(packet => ({ args: [JSON.stringify(packet)], output: cli(packet) }));
  assert.deepEqual(cases.map(c => JSON.parse(c.output).verdict), ["supported", "contradicted"]);
  writeFileSync(checks, JSON.stringify(cases));
  const { mode, grant } = fabric("bind", "plan", digest, checks);
  assert.equal(mode, "read");
  const receipt = fabric("bind", "verify", digest, checks, "--provider", providerPath, "--key", "check", "--grant", grant);
  assert.equal(receipt.stage, "verified");
  assert.equal(receipt.digest, digest);
  return { name, digest, sha };
}

function exercise({ name, digest }) {
  const packet = read(join(root, "examples/verify.json"));
  packet.probe.values.steps = ["send", "scan"];
  const requests = [
    { id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "check", version: "1" } } },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/call", params: { name: "fabric_search", arguments: { query: name } } },
    { id: 3, method: "tools/list", params: {} },
    { id: 4, method: "tools/call", params: { name: "fabric__entity__verify", arguments: { arg0: JSON.stringify(packet) } } },
  ];
  const input = requests.map(r => JSON.stringify({ jsonrpc: "2.0", ...r })).join("\n") + "\n";
  const responses = run("fabric", ["mcp", "--db", database], input).trim().split("\n").map(line => JSON.parse(line));
  const result = id => responses.find(r => r.id === id).result;
  const tool = result(3).tools.find(t => t.name === "fabric__entity__verify");
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(result(4).isError, false);
  const { output, digest: actual } = result(4).structuredContent;
  assert.equal(actual, digest);
  assert.equal(output, cli(packet));
  assert.equal(JSON.parse(output).verdict, "contradicted");
}

try {
  const binding = install();
  exercise(binding);
  console.log(JSON.stringify({ ...binding, tested: true, database: keep ? database : undefined }));
} finally {
  if (!keep) rmSync(dir, { recursive: true, force: true });
}
