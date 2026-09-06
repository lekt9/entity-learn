import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Memory, Knowledge, SemanticIndex, chunkKnowledgeText, renderKnowledgeHtml, openRouterEmbeddings,
  type EmbeddingRequest, type EmbeddingUsage, type KnowledgeClaim } from "../lib/index.js";

const writer = (key: string) => ({ key, producer: { kind: "agent" as const, reference: "fixture:compiler" } });
const source = (wiki: Knowledge, subject = "raw/conference", content = "In 2022, I presented my thesis at Harvard.") =>
  wiki.source({ subject, title: "Conference notes", text: content, reference: "fixture:source" }, writer(subject));
const claim = (id: string, basis: "stated" | "inferred" = "stated"): KnowledgeClaim => ({
  text: "The thesis presentation took place at Harvard in 2022.", basis,
  citations: [{ observation: id, path: ["text"], quote: "I presented my thesis at Harvard." }],
});
function fixture() { const memory = new Memory({ path: ":memory:", scope: "owner:a", clock: () => 1000 }); return { memory, wiki: new Knowledge(memory) }; }
const space = { model: "fixture/two-dim", dimensions: 2, revision: "fixture-v1" };

test("compiled pages pin verbatim passages, qualified claims and compiler provenance; replay is exact", () => {
  const { memory, wiki } = fixture();
  try {
    const raw = source(wiki); const draft = { subject: "wiki/presentation", title: "Presentation", claims: [claim(raw.id)] };
    const page = wiki.publish(draft, writer("page"));
    expect(wiki.publish(draft, writer("page")).id).toBe(page.id);
    expect(page.supports).toEqual([raw.id]); expect(page.dependsOn).toEqual([raw.id]);
    expect(wiki.get(page.id)?.verification).toBe("quote-presence-only");
    expect(wiki.get(page.id)?.citations[0]?.producer.reference).toBe("fixture:compiler");
    expect(wiki.lint().semanticTruthChecked).toBe(false); expect(wiki.lint().issues).toEqual([]);
    expect(() => wiki.publish({ ...draft, title: "Different" }, writer("page"))).toThrow("different input");
    expect(() => wiki.publish(draft, writer("page-again"))).toThrow("exact current");
  } finally { memory.close(); }
});

test("invalid/foreign citations and uncited pages never commit", () => {
  const { memory, wiki } = fixture(); const foreign = new Memory({ path: ":memory:", scope: "owner:b" });
  try {
    const raw = source(wiki); const other = source(new Knowledge(foreign));
    const publish = (claims: KnowledgeClaim[]) => wiki.publish({ subject: "wiki/x", title: "X", claims }, writer("bad"));
    const before = memory.exportArchive();
    expect(() => publish([])).toThrow("cited claims");
    expect(() => publish([claim(other.id)])).toThrow("unavailable");
    expect(() => publish([{ ...claim(raw.id), citations: [{ observation: raw.id, path: ["missing"], quote: "Harvard" }] }])).toThrow("path");
    expect(() => publish([{ ...claim(raw.id), citations: [{ observation: raw.id, path: ["text"], quote: "undergraduate course project" }] }])).toThrow("verbatim");
    expect(memory.exportArchive()).toEqual(before);
  } finally { memory.close(); foreign.close(); }
});

test("quote presence does not certify event identity or entailment; inferences are flagged for review", () => {
  const { memory, wiki } = fixture();
  try {
    const raw = source(wiki);
    const page = wiki.publish({ subject: "wiki/hypothesis", title: "Unverified hypothesis",
      claims: [{ ...claim(raw.id, "inferred"), text: "Perhaps the undergraduate poster was also at Harvard; not established by this thesis event." }] }, writer("hypothesis"));
    expect(wiki.get(page.id)?.claims[0]?.basis).toBe("inferred");
    expect(wiki.lint().issues).toEqual([{ observation: page.id, code: "inference_requires_review" }]);
    expect(wiki.lint().semanticTruthChecked).toBe(false);
  } finally { memory.close(); }
});

test("source corrections stale compiled pages, exact page corrections retain history, forgetting cascades", () => {
  const { memory, wiki } = fixture();
  try {
    const raw = source(wiki); const draft = { subject: "wiki/presentation", title: "Presentation", claims: [claim(raw.id)] };
    const page = wiki.publish(draft, writer("page"));
    const next = wiki.source({ subject: raw.subject, title: raw.title, text: "Correction: it was in 2023. I presented my thesis at Harvard.", reference: "fixture:correction", supersedes: raw.id }, writer("raw-update"));
    expect(wiki.get(page.id)?.hit.freshness).toBe("stale");
    expect(wiki.get(page.id)?.citations[0]?.state).toBe("superseded");
    expect(wiki.lint().issues).toContainEqual({ observation: page.id, code: "stale_inputs" });
    const revised = wiki.publish({ ...draft, supersedes: page.id, claims: [{ ...claim(next.id), text: "Thesis presented at Harvard in 2023." }] }, writer("page-update"));
    expect(memory.history(page.subject)).toHaveLength(2); expect(wiki.get(revised.id)?.hit.freshness).not.toBe("stale");
    memory.forget(raw.subject, next.id, "forget");
    expect(wiki.get(page.id)).toBeNull(); expect(wiki.get(revised.id)).toBeNull();
    expect(renderKnowledgeHtml(wiki, revised.id)).toBeNull(); expect(wiki.list().items).toEqual([]);
  } finally { memory.close(); }
});

test("generic writes cannot forge a trusted compiled-page view by omitting evidence dependencies", () => {
  const { memory, wiki } = fixture();
  try {
    const raw = source(wiki);
    const forged = memory.remember({ subject: "wiki/forged", title: "Forged", type: "knowledge-page",
      payload: { schema: "entity-learn.knowledge-page/v1", claims: JSON.parse(JSON.stringify([claim(raw.id)])) } }, writer("forged"));
    expect(() => wiki.get(forged.id)).toThrow("must pin every citation");
    expect(wiki.lint().issues).toEqual([{ observation: forged.id, code: "invalid_page" }]);
  } finally { memory.close(); }
});

test("knowledge chunks preserve every Unicode character and byte boundary; HTML is inert and escaped", () => {
  const original = "A😺東京\n\nquoted <script>alert('x')</script> & tail";
  const chunks = chunkKnowledgeText(original, 7);
  expect(chunks.join("")).toBe(original); expect(chunks.every(c => Buffer.byteLength(c) <= 7)).toBe(true);
  const { memory, wiki } = fixture();
  try {
    const raw = source(wiki, "raw/html", original);
    const page = wiki.publish({ subject: "wiki/html", title: "<img src=x onerror=alert(1)>", claims: [{ text: original, basis: "stated",
      citations: [{ observation: raw.id, path: ["text"], quote: original }] }] }, writer("html"));
    const html = renderKnowledgeHtml(wiki, page.id)!;
    expect(html).toContain("&lt;script&gt;"); expect(html).toContain("&lt;img src=x");
    expect(html).not.toContain("<script"); expect(html).not.toContain("<img"); expect(html).not.toContain("javascript:");
    expect(html).toContain("default-src &#39;none&#39;"); expect(html).toContain("<details>");
    expect(html).toContain("presence does not prove"); expect(html).toContain("focus-visible");
    const archive = memory.exportArchive(); memory.rebuild(); expect(renderKnowledgeHtml(wiki, page.id)).toBe(html);
    const restored = new Memory({ path: ":memory:", scope: memory.scope });
    try { restored.importArchive(archive); expect(new Knowledge(restored).get(page.id)?.claims).toEqual([{
      text: original, basis: "stated", citations: [{ observation: raw.id, path: ["text"], quote: original }],
    }]); } finally { restored.close(); }
  } finally { memory.close(); }
});

test("semantic prepare/commit are explicit, scoped, content/model-bound and disposable across rebuild", () => {
  const { memory, wiki } = fixture();
  try {
    const raw = source(wiki, "canine", "A dog enjoys a long walk."); const index = new SemanticIndex(memory, space);
    const page = index.prepare(); const before = memory.exportArchive();
    expect(page.documents).toHaveLength(1); expect(page.documents[0]?.text).toContain("A dog");
    expect(index.commit(page.documents, [[1, 0]]).accepted).toEqual([raw.id]);
    expect(index.prepare().documents).toEqual([]); expect(memory.exportArchive()).toEqual(before);
    const query = { search: "hound", vector: [1, 0], minSimilarity: 0.8 };
    expect(index.search(query).items[0]?.hit.observation.id).toBe(raw.id);
    expect(index.search(query).items[0]?.matchedBy).toEqual(["semantic"]);
    expect(new SemanticIndex(memory, { ...space, revision: "different" }).search(query).items).toEqual([]);
    expect(new SemanticIndex(memory, { ...space, dimensions: 3 }).prepare().documents).toHaveLength(1);
    memory.rebuild(); expect(index.search(query).items).toEqual([]);
    expect(index.search(query).reasons).toContain("missing_embeddings"); expect(index.prepare().documents).toHaveLength(1);
  } finally { memory.close(); }
});

test("invalid vector batches roll back, changed or forgotten heads cannot be indexed after asynchronous I/O", () => {
  const { memory, wiki } = fixture();
  try {
    const a = source(wiki, "raw/a"); const b = source(wiki, "raw/b"); const index = new SemanticIndex(memory, space);
    const docs = index.prepare().documents;
    expect(() => index.commit(docs, [[1, 0], [0, NaN]])).toThrow("finite");
    expect(index.prepare().documents).toHaveLength(2);
    expect(() => index.commit([docs[0]!, { ...docs[1]!, text: "tampered" }], [[1, 0], [1, 0]])).toThrow("changed");
    expect(index.prepare().documents).toHaveLength(2);
    wiki.source({ subject: a.subject, title: a.title, text: "Changed", reference: "fixture", supersedes: a.id }, writer("a-next"));
    memory.forget(b.subject, b.id, "forget-b");
    expect(index.commit(docs, [[1, 0], [1, 0]])).toEqual({ accepted: [], rejected: docs.map(d => d.observation) });
    expect(() => index.search({ search: "x", vector: [0, 0], minSimilarity: 0 })).toThrow("nonzero");
    expect(() => index.search({ search: "x", vector: [1, 0, 0], minSimilarity: 0 })).toThrow("configured number");
  } finally { memory.close(); }
});

test("hybrid keyset corpus scan finds old identifiers and paraphrases without an unconditional weak-match fallback", () => {
  const { memory, wiki } = fixture();
  try {
    const old = source(wiki, "ticket.00076", "A very old ticket about a dog.");
    for (let i = 0; i < 35; i++) source(wiki, `recent/${i}`, `Recent unrelated receipt ${i}`);
    const index = new SemanticIndex(memory, space);
    let after: string | undefined; let indexed = 0;
    do {
      const page = index.prepare({ ...(after ? { after } : {}), limit: 7 });
      if (page.documents.length) index.commit(page.documents, page.documents.map(d => d.observation === old.id ? [1, 0] : [0, 1]));
      indexed += page.documents.length; after = page.nextAfter ?? undefined;
    } while (after);
    expect(indexed).toBe(36);
    expect(index.search({ search: "ticket.00076", vector: [1, 0], minSimilarity: 0.9 }).items[0]?.hit.observation.id).toBe(old.id);
    expect(index.search({ search: "hound", vector: [1, 0], minSimilarity: 0.9 }).items).toHaveLength(1);
    expect(index.search({ search: "absentword", vector: [-1, -1], minSimilarity: 0.9 }).items).toEqual([]);
    expect(index.search({ search: "!!!", vector: [-1, -1], minSimilarity: 0.9 }).items).toEqual([]);
    expect(index.search({ search: "ticket.00076", vector: [0, 1], minSimilarity: 0.9 }).items[0]?.hit.observation.id).toBe(old.id);
    expect(index.search({ search: "hound", vector: [1, 0], minSimilarity: 0.9, maxCorpusBytes: 1024 }).reasons).toContain("corpus_byte_budget");
    const bounded = index.search({ search: "hound", vector: [1, 0], minSimilarity: 0.9, maxCandidates: 8 });
    expect(bounded.reasons).toContain("candidate_budget"); expect(bounded.scanned).toBe(8);
    expect(index.search({ search: "hound", vector: [1, 0], minSimilarity: 0.9 }).bytes).toBe(Buffer.byteLength(JSON.stringify(index.search({ search: "hound", vector: [1, 0], minSimilarity: 0.9 }))));
  } finally { memory.close(); }
});

test("persisted vectors survive reopen but never bypass scope, forgotten evidence or stale dependencies", () => {
  const dir = mkdtempSync(join(tmpdir(), "entity-semantic-")); const path = join(dir, "memory.sqlite");
  let memory = new Memory({ path, scope: "a" });
  try {
    const wiki = new Knowledge(memory); const raw = source(wiki); const page = wiki.publish({ subject: "wiki/p", title: "P", claims: [claim(raw.id)] }, writer("p"));
    const idx = new SemanticIndex(memory, space); const docs = idx.prepare().documents; idx.commit(docs, docs.map(() => [1, 0]));
    memory.close(); memory = new Memory({ path, scope: "a" }); const index = new SemanticIndex(memory, space);
    expect(index.prepare().documents).toEqual([]);
    const foreign = new Memory({ path, scope: "b" });
    try { expect(new SemanticIndex(foreign, space).search({ search: "hound", vector: [1, 0], minSimilarity: 0.8 }).items).toEqual([]); }
    finally { foreign.close(); }
    new Knowledge(memory).source({ subject: raw.subject, title: raw.title, text: "Changed", reference: "fixture", supersedes: raw.id }, writer("new"));
    const q = { search: "hound", vector: [1, 0], minSimilarity: 0.8 };
    expect(index.search(q).items).toEqual([]);
    expect(index.search({ ...q, includeStale: true }).items.map(h => h.hit.observation.id)).toEqual([page.id]);
    memory.forget(page.subject, page.id, "forget-page"); expect(index.search({ ...q, includeStale: true }).items).toEqual([]);
  } finally { memory.close(); rmSync(dir, { recursive: true, force: true }); }
});

const providerVector = (x: number, y: number) => [x, y, ...Array<number>(126).fill(0)];
const docRequest = (key: string, signal?: AbortSignal) => ({ key, purpose: "document" as const, ...(signal ? { signal } : {}) });
type EmbeddingFetch = (url: string, init: RequestInit) => Promise<Response>;
function providerFixture(override: { fetch?: EmbeddingFetch; timeoutMs?: number; reserve?: (r: EmbeddingRequest) => void } = {}) {
  const requests: EmbeddingRequest[] = []; const usages: EmbeddingUsage[] = []; const wire: { url: string; body: unknown }[] = [];
  const provider = openRouterEmbeddings({ apiKey: () => "fixture-only-not-a-real-key", revision: "fixture-v1", dimensions: 128,
    admission: { reserve: r => { override.reserve?.(r); requests.push(r); }, settle: (_r, u) => { usages.push(u); } },
    timeoutMs: override.timeoutMs ?? 1000,
    fetch: override.fetch ?? (async (url, init) => {
      wire.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return Response.json({ model: "google/gemini-embedding-2",
        data: [{ index: 1, embedding: providerVector(0, 2) }, { index: 0, embedding: providerVector(3, 0) }], usage: { prompt_tokens: 4, total_tokens: 4 } });
    }),
  });
  return { provider, requests, usages, wire };
}

test("OpenRouter text adapter reserves before a single fixed-endpoint request and reorders/normalizes indexed vectors", async () => {
  const { provider, requests, usages, wire } = providerFixture();
  const result = await provider.embed(["dog", "cat"], docRequest("fixture"));
  expect(result.vectors).toEqual([providerVector(1, 0), providerVector(0, 1)]); expect(requests).toHaveLength(1); expect(usages).toHaveLength(1);
  expect(wire[0]?.url).toBe("https://openrouter.ai/api/v1/embeddings");
  expect(wire[0]?.body).toMatchObject({ model: "google/gemini-embedding-2", encoding_format: "float", dimensions: 128, input: ["title: none | text: dog", "title: none | text: cat"],
    provider: { allow_fallbacks: false, data_collection: "deny", zdr: true, max_price: { prompt: "0.2" } } });
  expect(JSON.stringify(requests)).not.toContain("dog"); expect(JSON.stringify(requests)).not.toContain("fixture-only-not-a-real-key");
  expect(provider.space.revision).toBe("gemini-asymmetric-search/v1:fixture-v1");
  await provider.embed(["dog", "cat"], { key: "queries", purpose: "query" });
  expect(wire[1]?.body).toMatchObject({ input: ["task: search result | query: dog", "task: search result | query: cat"] });
});

test("UTF-8 BOM is stripped before parsing provider JSON", async () => {
  const f = providerFixture({ fetch: async () => new Response("\uFEFF" + JSON.stringify({ model: "google/gemini-embedding-2",
    data: [{ index: 0, embedding: providerVector(1, 0) }], usage: { prompt_tokens: 1, total_tokens: 1 } }), { headers: { "content-type": "application/json" } }) });
  expect((await f.provider.embed(["a"], docRequest("bom"))).vectors).toEqual([providerVector(1, 0)]);
});

test("cloud calls refuse secret/oversize input, denied budgets and pre-cancelled calls before egress", async () => {
  let calls = 0;
  const fetch: EmbeddingFetch = async () => { calls++; throw new Error("must not run"); };
  const { provider, requests } = providerFixture({ fetch });
  await expect(provider.embed(["x".repeat(4097)], docRequest("size"))).rejects.toThrow("no silent truncation");
  await expect(provider.embed(["Authorization: Bearer fixture-secret"], docRequest("secret"))).rejects.toThrow("Credential");
  await expect(provider.embed(["dog"], docRequest("abort", AbortSignal.abort()))).rejects.toThrow("reservation retained");
  const denied = providerFixture({ fetch, reserve: () => { throw new Error("no budget"); } });
  await expect(denied.provider.embed(["dog"], docRequest("denied"))).rejects.toThrow("no automatic retry");
  expect(calls).toBe(0); expect(requests).toEqual([]);
});

test("provider protocol failures and hung/late transports stay bounded without leaking response bodies or retrying", async () => {
  for (const body of [
    { model: "foreign", data: [] },
    { model: "google/gemini-embedding-2", data: [{ index: 0, embedding: [1] }] },
    { model: "google/gemini-embedding-2", data: [{ index: 0, embedding: providerVector(1, 0) }], usage: { prompt_tokens: -1 } },
  ]) {
    let calls = 0; const f = providerFixture({ fetch: async () => { calls++; return Response.json(body); } });
    await expect(f.provider.embed(["dog"], docRequest("protocol"))).rejects.toThrow("no automatic retry");
    expect(calls).toBe(1); expect(f.requests).toHaveLength(1); expect(f.usages).toEqual([]);
  }
  const f = providerFixture({ timeoutMs: 15, fetch: async () => new Promise(() => {}) });
  const start = Date.now(); await expect(f.provider.embed(["dog"], docRequest("timeout"))).rejects.toThrow("reservation retained");
  expect(Date.now() - start).toBeLessThan(500); expect(f.requests).toHaveLength(1);
  const secret = providerFixture({ fetch: async () => { throw new Error("provider says private-input-and-key"); } });
  await expect(secret.provider.embed(["dog"], docRequest("secret-error"))).rejects.toThrow("Embedding request failed; reservation retained, no automatic retry");
});

test("oversize streams, duplicate indices and accounting overruns are retained as failed single attempts", async () => {
  for (const response of [
    () => new Response("x".repeat(2 * 1024 * 1024 + 1), { headers: { "content-type": "application/json" } }),
    () => Response.json({ model: "google/gemini-embedding-2", data: [{ index: 0, embedding: providerVector(1, 0) }, { index: 0, embedding: providerVector(1, 0) }] }),
  ]) {
    let calls = 0; const f = providerFixture({ fetch: async () => { calls++; return response(); } });
    await expect(f.provider.embed(["a", "b"], docRequest("bad-stream"))).rejects.toThrow("reservation retained");
    expect(calls).toBe(1); expect(f.requests).toHaveLength(1); expect(f.usages).toEqual([]);
  }
  const f = providerFixture({ fetch: async () => Response.json({ model: "google/gemini-embedding-2", data: [{ index: 0, embedding: providerVector(1, 0) }],
    usage: { prompt_tokens: 100000, total_tokens: 100000, cost: 1 } }) });
  await expect(f.provider.embed(["a"], docRequest("overrun"))).rejects.toThrow("reservation retained");
  expect(f.usages[0]?.costUsd).toBe(1);
  const malformed = providerFixture({ fetch: async () => Response.json({ model: "google/gemini-embedding-2", data: [{ index: 0, embedding: [1] }],
    usage: { prompt_tokens: 1, total_tokens: 1, cost: 0.0000002 } }) });
  await expect(malformed.provider.embed(["a"], docRequest("malformed-charged"))).rejects.toThrow("no automatic retry");
  expect(malformed.usages[0]?.costUsd).toBe(0.0000002);
});

test("late responses after a hard timeout cannot settle usage or escape cancellation", async () => {
  let resolve!: (r: Response) => void; let cancelled = false;
  const f = providerFixture({ timeoutMs: 10, fetch: () => new Promise(r => { resolve = r; }) });
  await expect(f.provider.embed(["a"], docRequest("late"))).rejects.toThrow("no automatic retry");
  resolve(new Response(new ReadableStream({ cancel() { cancelled = true; } }), { headers: { "content-type": "application/json" } }));
  await new Promise(r => setTimeout(r, 10));
  expect(cancelled).toBe(true); expect(f.usages).toEqual([]);
});
