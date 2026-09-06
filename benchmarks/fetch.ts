import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATASET, hash } from "./locomo.ts";

// Explicit public download only. The benchmark runner itself is offline.
const directory = join(import.meta.dirname, ".cache");
const path = join(directory, "locomo10.json");
if (existsSync(path)) {
  if (hash(readFileSync(path)) !== DATASET.sha256) throw new Error("Cached dataset digest mismatch; inspect/remove that file explicitly");
} else {
  const response = await fetch(DATASET.url, { signal: AbortSignal.timeout(60000) });
  if (!response.ok || !response.body) throw new Error(`Dataset download failed: HTTP ${response.status}`);
  const chunks: Uint8Array[] = []; let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024) throw new Error("Dataset download exceeds 8 MiB");
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (hash(bytes) !== DATASET.sha256) throw new Error("Downloaded dataset digest mismatch");
  mkdirSync(directory, { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`; writeFileSync(temporary, bytes); renameSync(temporary, path);
}
console.log(JSON.stringify({ path, ...DATASET }));
