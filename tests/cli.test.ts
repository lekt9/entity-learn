import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { spawnSync, spawn } from "node:child_process";

const cli = resolve("bin/entity-learn.mjs"); const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "entity-cli-test-")); dirs.push(dir); const db = join(dir, "memory.sqlite");
  const run = (...args: string[]) => spawnSync("node", ["--no-warnings", cli, ...args, "--db", db, "--scope", "test"], { encoding: "utf8" });
  return { dir, db, run };
}
test("Node CLI learns only approved file sources, queries numeric IDs, and pins history", () => {
  const { run, dir } = fixture(); const file = join(dir, "issues.json");
  writeFileSync(file, JSON.stringify([{ number: 76, title: "Crash" }]));
  const learned = run("learn", "--file", file, "--id", "issues", "--namespace", "github/org/repo", "--type", "issue");
  expect(learned.status).toBe(0); const source = JSON.parse(learned.stdout);
  expect(run("refresh", "issues").status).toBe(1);
  expect(run("approve", "issues", "--revision", source.revision).status).toBe(0);
  const refreshed = run("refresh", "issues", "--key", "refresh1"); expect(refreshed.status).toBe(0);
  const observation = JSON.parse(refreshed.stdout).observations[0];
  writeFileSync(file, "[]");
  const query = run("query", "--search", "76"); expect(query.status).toBe(0);
  expect(JSON.parse(query.stdout).items[0].observation.id).toBe(observation); // Query did not refresh.
  expect(run("refresh", "issues", "--key", "refresh2").status).toBe(0);
  expect(JSON.parse(run("query").stdout).items).toEqual([]);
  expect(JSON.parse(run("get", observation).stdout).observation.payload.number).toBe(76);
});
test("old shell learning and unknown flags fail without executing commands", () => {
  const { run, dir } = fixture(); const marker = join(dir, "must-not-exist");
  expect(run("learn", `touch ${marker}`).status).toBe(1); expect(existsSync(marker)).toBe(false);
  expect(run("query", "--scope-from-model", "other").status).toBe(1);
  expect(run("remember", "{}").status).toBe(1);
});
test("library import never dispatches CLI arguments or creates a store", () => {
  const { dir } = fixture(); const marker = join(dir, "must-not-exist");
  const code = `process.argv=['node','entity-learn','learn',${JSON.stringify(`touch ${marker}`)}]; await import(${JSON.stringify(resolve("dist/index.js"))});`;
  const result = spawnSync("node", ["--no-warnings", "--input-type=module", "-e", code], { encoding: "utf8", env: { ...process.env, HOME: dir } });
  expect(result.status).toBe(0); expect(result.stdout).toBe(""); expect(existsSync(marker)).toBe(false); expect(existsSync(join(dir, ".agent-org"))).toBe(false);
});
test("concurrent Node processes retain all writes in one journal", async () => {
  const { db } = fixture();
  const write = (i: number) => new Promise<void>((resolveWrite, reject) => {
    const child = spawn("node", ["--no-warnings", cli, "remember", JSON.stringify({ subject: `item/${i}`, title: `Item ${i}`, type: "fact", payload: i }), "--db", db, "--scope", "test", "--key", `key${i}`]);
    let error = ""; child.stderr.on("data", chunk => { error += chunk; }); child.stdout.resume();
    child.on("error", reject); child.on("exit", status => status === 0 ? resolveWrite() : reject(new Error(error)));
  });
  await Promise.all([0, 1, 2, 3].map(write));
  const result = spawnSync("node", ["--no-warnings", cli, "query", "--db", db, "--scope", "test"], { encoding: "utf8" });
  expect(result.status).toBe(0); expect(JSON.parse(result.stdout).items).toHaveLength(4);
}, 30000);
