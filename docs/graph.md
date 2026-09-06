# Read-only memory graphs and Unlock browser indexing

`memoryGraph` projects canonical scoped observations into display nodes and named edges. It does not add another graph database, execute sources, call an embedding model, or replay a request.

```ts
import { memoryGraph } from "entity-learn";

const view = memoryGraph(memory, { limit: 32 });
// view.nodes: labels, observation IDs, provenance, freshness and state; no payloads
// view.edges: supports, depends_on, supersedes, related:<label>, produced_by
// view.nextAfter: next current-record window; restart accumulation if sourceVersion changes
```

The same export is available from `entity-learn/cloudflare`. The host supplies an already scoped `Memory` and authenticates its viewer. Selecting a scope is not authentication.

## Bounds and meaning

- Default 32 current roots; `limit` accepts 1–64. `after` is a current-record keyset cursor, not an offset into a vector index.
- At most 128 nodes, 384 edges and 128 KiB serialized output. Every omission is disclosed. Labels may be shortened; exact IDs remain available for pinned reads.
- Pinned historical supports and correction history are expanded within those bounds. A cited old observation is never replaced by its new head. Suppression applies to nodes and transitive evidence; unavailable endpoints do not become revealing placeholders.
- Referenced source registrations expose status, revision and failure counts, never locators, recipes or error bodies. Unreferenced registrations remain available through the separate sources API, not this graph.
- Graph relationships, observation types and quotations do not establish truth or grant execution. `verification` is `recorded-structure-only`. A graph is not a semantic correctness or embedding-coverage audit.
- The cursor covers the current-root window; related historical nodes can recur in another window. A nonzero cursor reports `page_window`. Do not add per-page node counts to claim a unique corpus size.

## Unlock integration

Unlock's existing browser pipeline uses entity-learn for a **separate owner-bound request-pointer store**. It retains request structure, local embeddings and type-only response shape, not raw response bodies. This remains separate from compiled personal knowledge and optional cloud embeddings.

Browser request retrieval now uses `Memory.scan()` rather than enumerating only 100 recent recall results. It considers up to 10,000 current pointers or 16 MiB of serialized pointer observations, keeps only the best requested results, and bounds returned items to 24,000 bytes. It discloses limits, incompatible embedding spaces and missing native evidence. The query uses the existing local embedding provider; search does not authorize or execute replay. No relevance-floor calibration or answer-accuracy improvement is claimed by this change.

Automatic browser indexing emits a value-free `AikoRequestMemoryIndexed` receipt after a successful write. A stable native occurrence ID makes transport redelivery idempotent. The existing failure path also records a keyed receipt. Old histories without success receipts are not retroactively presented as successfully indexed.

## Admin panel

In the sibling Unlock checkout, open **`/control` → Node graph** with an existing operator/account token. Select **Account knowledge** or **Browser indexing**. Filter loaded nodes, select a node for provenance and named relationships, switch between diagram and list, and page through bounded windows. The existing five-second refresh reads the selected window only. It does not chase an unbounded history to find the latest event.

`GET /api/control/memory-graph?account=<owner>&after=<observation>&browserAfter=<sequence>` is authenticated and returns `Cache-Control: no-store`. Node operator/account permissions and Worker per-account storage bindings are preserved. Tokens stay in tab memory, not URLs or browser storage. Locking/account switching clears the graph; a failed graph refresh clears the old view. Graph content is text, not generated executable markup.

The knowledge lane reads canonical evidence in one SQLite snapshot. The browser lane independently reads up to 1,024 foreground events in batches of at most 129 rows, retaining at most 4 MiB of structural events. It reuses Unlock's native trace validation to show observed request dependencies, prepared definitions, pending evidence and index receipts. Query values, headers, cookies, response bodies and vectors are not included. Nested model/tool text does not become native graph authority.

**Browser receipts are historical, not current pointer availability.** The panel deliberately does not open a browser, provision a VM, inspect private response values, embed data, or hydrate a request. Missing trace prerequisites outside the selected window are disclosed; no fake dependency edges are filled in. The two lanes report independent snapshots, not a cross-store transaction or execution authorization. Forgetting knowledge does not erase independent native browser receipts or downloaded views.

Offline tests cover graph structure, scopes, suppression, pinned history, source failures, budgets, older-pointer retrieval, native receipt redelivery and HTTP/Worker bindings. Browser layout, keyboard and responsive behavior still require an interactive browser pass; the prior Chrome permission gate has not been bypassed. No paid calls, personal-memory import, deployment or service restart was performed.
