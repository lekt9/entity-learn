# Evidence, compiled knowledge, retrieval and views

The pipeline is **recorded evidence → compiled pages → cited answers → safe views**. It uses the existing journal, observations, exact-head corrections and evidence graph. There is no wiki daemon, second source of truth, autonomous compiler or executable pointer resolver. The host's Tardie actor performs compilation and scheduling.

## Compile without inventing authority

```ts
import { Memory, Knowledge, renderKnowledgeHtml, type WriteOptions } from "entity-learn";

const memory = new Memory({ path: "./memory.sqlite", scope: "host-bound-owner" });
const knowledge = new Knowledge(memory);
const options = (key: string): WriteOptions => ({ key, producer: { kind: "agent", reference: "host:compiler-turn" } });
const raw = knowledge.source({
  subject: "raw/review", title: "Review notes", reference: "host:source-receipt",
  text: "The review is on Friday.",
}, options("source-1"));
const page = knowledge.publish({
  subject: "wiki/review", title: "Review plan",
  claims: [{
    text: "The review is scheduled for Friday.", basis: "stated",
    citations: [{ observation: raw.id, path: ["text"], quote: "The review is on Friday." }],
  }],
}, options("page-1"));

knowledge.get(page.id);             // pinned claims + original citation status
knowledge.lint({ limit: 16 });      // structural/staleness audit, with nextAfter
const html = renderKnowledgeHtml(knowledge, page.id);
memory.close();
```

The host assigns scope, producer and replay key. `source()` admits supplied text; it does **not** read a file, fetch a URL, or certify the author's identity. Existing ordinary observations, Tardie log episodes and Contract imports can also be cited using a JSON payload path and verbatim quotation.

A page contains 1–24 claims, each labeled `stated` or `inferred`, with 1–8 citations. At most 16 distinct evidence observations may be used. Every citation becomes both `supports` and `dependsOn`. Source corrections stale the page; source suppression hides it. Page corrections require the exact `supersedes` receipt. Replaying the same host write key returns the original receipt; changed input is rejected.

Quotation validation checks presence at the pinned payload path—not entailment, truth, attribution or event identity. A thesis poster does not establish an undergraduate poster's location. Keep actors, events, dates, roles, qualifications and uncertainty explicit. Observation time is **not** a substitute for event time. Do not ban useful personalization inferences; label and review them.

`Knowledge.get()` revalidates the schema, citation closure and quotations even if someone created the record through ordinary `remember()`. `lint()` flags malformed pages, stale inputs and inferred claims needing review. It is not an LLM truth audit, contradiction detector or proof that all raw sources were compiled. Follow pagination and check coverage before describing a whole corpus. A nonzero cursor discloses an excluded prefix (`page_window`); when accumulating pages across calls, restart if `sourceVersion` changes.

`chunkKnowledgeText(text, maxBytes = 3000)` performs explicit lossless UTF-8-bounded chunking, up to 4 MiB input. It does not summarize, discard whitespace or write anything. The caller supplies stable chunk subjects, provenance and per-chunk write keys. For updates, use native CAS and explicit suppression for removed chunks; no hidden bulk migration occurs.

## Read-only rendering, not executable generated UI

`renderKnowledgeHtml(knowledge, observation)` returns an escaped, standalone HTML snapshot or `null` when unavailable. Claims and quotations are text, never accepted HTML or JavaScript. Native disclosure controls expose provenance and evidence timestamps. The view has no remote assets, scripts, forms, external links or network requests; a restrictive CSP is included. It is bounded to 512 KiB, keyboard accessible, responsive and printable.

A host may serve the view only after owner authentication. Embed snapshots in an iframe with an **empty `sandbox` attribute**, not `innerHTML` in the application's DOM. An authenticated editable UI can submit a new `PageDraft` with exact-head CAS; this implementation does not execute model-generated editors, arbitrary widgets or scripts. Downloaded HTML is an independent copy and cannot be revoked by later forgetting.

## Read-only graph inspection

`memoryGraph(memory, { after?, limit? })` returns bounded canonical nodes and named evidence relationships, without payloads, source recipes, embeddings or execution. See [graph API and Unlock browser integration](graph.md) for scope, pagination, historical receipts and the authenticated admin panel.

## Explicit semantic projections

Using an open `memory` handle and a host-approved `provider`:

```ts
import { SemanticIndex } from "entity-learn";

const index = new SemanticIndex(memory, provider.space, provider.maxInputBytes);
const batch = index.prepare({ limit: Math.min(8, provider.maxBatch) }, hostAllowsEgress);
if (batch.documents.length) {
  const embedded = await provider.embed(batch.documents.map(d => d.text), {
    key: hostCallKey, purpose: "document", signal,
  });
  index.commit(batch.documents, embedded.vectors);
}
// Follow batch.nextAfter explicitly. Check oversized-document and policy exclusions.

const query = await provider.embed([question], {
  key: separateHostCallKey, purpose: "query", signal,
});
const results = index.search({
  search: question, vector: query.vectors[0], minSimilarity: hostSelectedFloor,
}, hostAllowsContext);
```

`SemanticIndex` contains **no provider**. `prepare`, `commit`, `search`, `clear`, ordinary `recall`, `get`, history and rebuild cannot call a model or execute sources. Provider I/O is a separate explicit host action. `commit` rechecks the original text, receipt, current head, scope and accessible evidence after asynchronous embedding; changed/suppressed heads are rejected. Invalid batches roll back atomically.

Vectors are disposable SQLite rows bound to scope, immutable observation, content digest, model, host revision, dimensions and document format. They never supply display text or authority. Every result is hydrated from canonical records and checked for suppression, current heads, source state and dependency freshness. Finite nonzero vectors are normalized; incompatible spaces never mix. The table is created only on an explicit projection write, so a read-only pre-index store remains readable. Vectors are omitted from evidence archives and cleared by rebuild/import. Re-embedding afterward requires a new explicit, budgeted action. Suppression is not physical vector erasure; `clear()` discards this space's projection.

Hybrid search scores individual observations, not deduplicated entities. It combines bounded BM25 and cosine lists using reciprocal rank fusion, with exact-subject priority. All candidates—including graph neighbors—must earn query relevance themselves; this API does not fill results with unscored graph hops. An explicit similarity floor is required and **is not calibrated confidence**. There is no mandatory minimum of three weak matches. Punctuation-only queries do not accidentally turn lexical search into a corpus dump.

The keyset walk avoids recent-N preselection, but is still bounded: default 10,000 records, 4 MiB of retained candidate receipts, 10 results and 12,000 output bytes; maximum corpus allowance 16 MiB. Missing vectors, corpus/candidate/output bounds, source failures, stale exclusions and host policy all disclose partial coverage. Oversize embedding documents are skipped, not truncated. Normal `Memory.recall()` defaults are unchanged. Use exact `subject` recall for an identifier outside the bounded scan. `Memory.scan()` also exposes bounded keyset pages independently of embeddings.

## Optional OpenRouter capability

`openRouterEmbeddings({ apiKey: () => environmentKey, admission, revision })` uses only `https://openrouter.ai/api/v1/embeddings` and `google/gemini-embedding-2`. It reads no environment variable itself. The host must supply both durable `reserve` and `settle` admission callbacks; keys belong to recorded host calls, never model arguments.

Public documentation/catalog research verified:

- Text context: 8,192 tokens. Default output: 3,072 dimensions; supported 128–3,072, Google recommends 768/1,536/3,072.
- Catalog text rate: **$0.20 per million input tokens**; the EU endpoint advertised $0.22 and is excluded by the adapter's $0.20 routing ceiling.
- Gemini Embedding 2 uses prompt instructions, **not** Embedding-001's `task_type`: queries use `task: search result | query: …`; documents use `title: none | text: …`. The pair's format version is part of the embedding space identity.
- OpenRouter's embeddings contract supports string arrays, float encoding, dimensions and indexed vectors. The adapter requires exactly one indexed vector per input, the requested model/dimension, and valid usage counters. Aggregated or malformed output is rejected.

Requests are text-only, at most eight inputs and 4,096 UTF-8 bytes per original input; prefixes are included in the byte-based token reservation. No silent truncation, redirects, fallback models or automatic retries. Requests require no-data-collection and ZDR routing and cap token/per-request pricing. Unsupported routing/parameters fail closed. A whole-request timeout defaults to 30 seconds (maximum 60); responses are limited to 2 MiB. Errors do not expose provider bodies, inputs or credentials. Unknown usage retains its reservation; overruns must stop admission.

Model aliases can change upstream. The revision is a **host identity**, not vendor attestation: operators must bump it when provider/model/config semantics change. Conservative token-rate reservations are not reconciled invoices or credit-purchase fees.

**No paid OpenRouter call, personal-memory upload or end-to-end accuracy benchmark was performed for this change.** Live provider compatibility, retrieval calibration, actual dimensions/usage and model-backed accuracy still need an explicitly authorized test with a rotated environment-bound key and spending cap.

## Pattern provenance and limits

General patterns were independently implemented after read-only inspection of `steefpls/memory-index` at `ff8d331d52400e494e869e0e51b204457c5acd3a`: per-observation embeddings, canonical hydration of vector hits, and independently query-scored neighbors. No license declaration was found; no upstream implementation was copied or executed. Its unconditional three-result fallback, Chroma/NetworkX dependency stack, automatic embedding/recalibration and background librarian were not adopted.

The HTML/compiled-wiki ideas are adopted as data and host-owned workflows, not a clone of Flipbook or a new generative-UI runtime. SQLite remains authority; Tardie remains the runtime. Offline fixtures prove plumbing, bounds and safety properties—not improved full-loop answer accuracy. The unfavorable [completed smoke results](agent-benchmarks.md#repair-result) remain unchanged.

Public references: [OpenRouter embeddings](https://openrouter.ai/docs/api_reference/embeddings), [request contract](https://openrouter.ai/docs/api/api-reference/embeddings/submit-an-embedding-request), [embedding catalog](https://openrouter.ai/api/v1/embeddings/models), [model endpoints](https://openrouter.ai/api/v1/models/google/gemini-embedding-2/endpoints), [Google embeddings/task formats](https://ai.google.dev/gemini-api/docs/embeddings). Research responses and hashes are retained in the ignored `benchmarks/runs/memory-index-integration-research/` manifests and `benchmarks/.cache/memory-index-research/` cache.
