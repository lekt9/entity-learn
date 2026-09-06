import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { freemem, totalmem, loadavg } from "node:os";
import { join, resolve } from "node:path";

// Optional systems-suite wrapper. Records host contention; never kills other processes.
const root = resolve(import.meta.dirname, "..");
if (process.argv.length !== 3 || process.argv[2] === "--help") {
  console.log("Usage: node benchmarks/measure-host.mjs FRESH_OUTPUT_DIRECTORY (build first)");
  process.exit(process.argv[2] === "--help" ? 0 : 1);
}
const out = resolve(process.argv[2]);
if (existsSync(out)) throw new Error("Choose a fresh output directory; existing telemetry will not be overwritten");
mkdirSync(out, { recursive: true });
const pressure = name => { try { return readFileSync(`/proc/pressure/${name}`, "utf8"); } catch { return null; } };
const snapshot = () => ({ at: new Date().toISOString(), freeBytes: freemem(), totalBytes: totalmem(), load: loadavg(),
  pressure: Object.fromEntries(["cpu", "io", "memory"].map(name => [name, pressure(name)])) });
const snapshots = [snapshot()];
const timer = setInterval(() => snapshots.push(snapshot()), 1000);
let finished = false;
const finish = (code, signal = null) => {
  if (finished) return; finished = true;
  clearInterval(timer); clearTimeout(deadline); snapshots.push(snapshot());
  writeFileSync(join(out, "host-telemetry.json"), JSON.stringify({ directory: realpathSync(out), samplingMs: 1000, exitCode: code, signal, snapshots }, null, 2));
  process.exitCode = code;
};
const child = spawn(process.execPath, ["--experimental-strip-types", "benchmarks/run.ts", "--suite", "systems", "--out", out], { cwd: root, stdio: "inherit" });
const deadline = setTimeout(() => child.kill("SIGTERM"), 15 * 60 * 1000);
child.once("error", () => finish(1));
child.once("exit", (code, signal) => finish(code ?? 1, signal));
process.once("SIGINT", () => child.kill("SIGINT"));
process.once("SIGTERM", () => child.kill("SIGTERM"));
