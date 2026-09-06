# Verification of 0.2 implementation

## Checks

- `npm run check`: builds library/CLI, typechecks library + tests + example + benchmark TypeScript, and runs 92 passing Bun tests (606 expectations), including six Python dataset checks and native Tardigrade fixture-provider integration. Archived benchmark run/cache copies are excluded from test discovery and typechecking.
- `tdg build examples/tardigrade/actor.ts --out /tmp/entity-learn-memory-actor-final --json`: builds `memory-assistant`.
- `npm pack --dry-run --ignore-scripts --json` after the build: confirms public library declarations, CLI, example, and docs are packaged; no database, HUD server, node_modules, or personal files.
- Offline installation of the built tarball in an empty temporary project: core import, remember, pinned get, recall, and CLI help pass without installing Tardigrade/Effect.
- `npm audit --omit=dev`: zero reported vulnerabilities.
- `git diff --check`: clean.

Runtime used: Node 24.18.1, Bun 1.4.0, Tardie 0.5.0, Effect 4.0.0-rc.110; agent-benchmark preparation/tests also use Python 3.13.5. Node 22.13 is the declared minimum, not an independently tested runtime in this verification.

## What the tests establish

- Numeric IDs, Unicode, namespace isolation, and stable unkeyed-array identities.
- Scoped exact reads, scoped ranking/version reporting, and scope-safe evidence/relationships.
- Conditional corrections, multi-process writes, idempotent requests, and rejection of changed retry input.
- Deduplicated payload artifacts, pinned historical bytes, journal/projection repair, and corrupt-artifact rejection.
- Explicit source approval, no execution during recall/pinned reads/rebuild, source-race protection, expiry, removal, failure labeling, quarantine, and deadlines.
- Bounded regular-file reads, including rejection of FIFOs before opening can block.
- Transitive dependency freshness, support citations, graph/byte/candidate bounds, and suppression without claiming physical erasure.
- Cache-only legacy migration without executing/persisting legacy commands, including keyed-map identities.
- Contract export digest checking and distinct receipts for different settlements sharing evidence bytes.
- Pure Tardigrade package derivation; host-bound grants; rejection of model-controlled scope/provenance.
- Actual code-mode dispatch through durable local Tardigrade hosts, cross-thread recall, and crash recovery after memory commits but before acknowledgement.
- Import of an actual fixture host's public log into episode entities, then relationship traversal to that thread's remembered decision.
- Bounded log windows, source coverage/cursors, metadata-only defaults, host-selected content, explicit relationship hints, and credential rejection.

## Review findings addressed

The review caught and fixed lost upstream adapter citations, non-deduplicated payload storage, unscoped retrieval version counts, log-window coverage loss, unkeyed identities changing with array cardinality, FIFO opening that could outlive a deadline, and inconsistent first/replayed refresh-result envelopes. The old shell-interpolating HUD entrypoint is disabled and its obsolete renderer removed.

## Memory benchmark follow-up

The [benchmark report](benchmarks.md) covers all ten public LoCoMo conversations: 5,882 admitted turns and 1,533 scored questions after disclosed exclusions. It reports evidence retrieval, not answer accuracy. Synthetic scaling exposed the default candidate window's older-record misses; latency was affected by severe host contention. No memory retrieval implementation was tuned during the baseline, and no paid models were used.

## Full agent-loop follow-up

The [agent benchmark protocol](agent-benchmarks.md) adds LongMemEval-S and PersonaMem-v2 text/32k adapters. Offline tests cover source-only ingestion, chronology, profile exclusion, deterministic MCQ options, held-out partitions, isolated generated code, pre-request spending gates, and complete native Tardigrade inference/tool/grade plumbing with a fixture SSE provider.

Review also caught and fixed two integration hazards: Bun compatibility handles can leave committed data in WAL after closing, so a snapshot must explicitly checkpoint before copying; Tardigrade inference idempotency derives from turn IDs, so benchmark turn IDs must be unique across actors and threads. The tests exercise both. Public dataset preparation and fixture tests are not live model answer scores.

The live Codegraff/GLM smoke then exposed a native response-tee cancellation hang. An offline reproduction confirmed it; new tests verify an independent inference deadline even when fetch/cancellation ignores abort, raw reasoning-delta idle accounting, response byte limits, and conservative accounting after interruption. The revised live runs accepted 42 writes (including four corrections) and recalled prior-thread memories, but stopped on 90-second model deadlines after 1/20 and 13/81 ingestion chunks. No memory-backed answer phase was reached. All attempts, including the original hang and $0.092639 total accounted cost, are retained in the [live smoke report](agent-benchmarks.md#live-smoke-result).

An authorized [repair run](agent-benchmarks.md#repair-result) then completed all 101 chunks and all three arms on both cases: 341 new physical requests, no model-request timeout, and twelve valid requests beyond the old 90-second limit. It used an explicit five-minute inference allowance, batched ingestion guidance, correct return-shape documentation, SSE terminal framing, and content-free wire diagnostics. Both memory arms scored 0/1 on each dataset; LongMemEval's no-memory control was correct. Total accounting including prior attempts is $0.30239845, with three earlier unknown-usage reservations retained. All failures and errors remain archived. The measured memory core was frozen separately from the concurrent storage/Cloudflare refactor.

Post-run review found and fixed an answer-log filename collision: the memory answer thread had added Tardigrade tables to the primary memory database after the answer checkpoints were cloned. A regression now checks that answer logs have separate filenames and primary stores contain no thread tables. This offline naming fix was not retroactively applied to the measured run; its database-size caveat is retained. Final checks verified all 46 recorded source hashes, 15 copied SQLite stores, and a credential scan of 239 retained files.

## Compiled knowledge and semantic projection follow-up

[Recorded verification and source hashes](../benchmarks/results/knowledge-integration.json).

[Knowledge primitives](knowledge.md) add pinned quoted claims, current-input staleness, safe HTML, explicit model/content-bound vector projections and bounded hybrid retrieval. The final library gate has **89 passing tests / 582 expectations / eight files**, plus build and typechecking. Provider responses are fixtures, not live OpenRouter calls. Native DO parity, read-only pre-index stores, exact-head races, corpus/byte bounds, punctuation-only/weak queries, private-policy filtering, malformed responses, conservative charge retention, cancellation and UTF-8 BOM handling are covered.

Unlock's focused native memory/wiki/SDK/gateway/Worker tests have **33 passes / 238 expectations / five files**. Its earlier full gate passed. A later full check, after concurrent channel-response changes, reports a new missing `tardie/inference/model` test import and six unrelated channel-response/tool-count expectations failing; those changes were preserved, not hidden or rewritten. Web and native builds passed. The final whole Unlock working tree is **not** certified green by this memory change.

A synthetic HTML preview is retained under `benchmarks/runs/memory-index-integration-research/knowledge-preview.html`. Browser-harness reached Chrome's remote-debugging permission gate; no screenshot, interactive layout or accessibility-browser result is claimed. Renderer safety is covered by offline escaping/CSP tests.

Review resolved lazy projection schema creation for old read-only stores, exact-identifier priority, empty lexical query fallback, corpus memory bounds, canonical usage accounting even for invalid vectors, persistent allowance stops on accounting overflow, and transitive private-example consent in Unlock. A concurrent explicit `ignoreBOM:false` edit in Unlock was merged back into the library, not overwritten. Package dry-run lists 57 public files and no benchmark caches, stores or secret files.

No new answer-accuracy result, paid OpenRouter request, personal-memory egress, deploy, service restart or commit is implied. The earlier unfavorable agent-loop reports and source snapshots remain unchanged.

## Browser indexing and admin graph follow-up

The [graph API and Unlock integration](graph.md) adds bounded canonical graph views, keyset scanning of browser request pointers, and native keyed index receipts. The library gate now passes **92 tests / 606 expectations / nine files**, including pinned history, source-failure metadata, suppression, relation cycles and graph limits. The final focused Unlock graph/request/controller/browser-learning plus knowledge/wiki/SDK/gateway/Worker suite passes **54 tests / 397 expectations / nine files**; both native hosts register the receipt occurrence keys. Graph HTTP tests cover owner/operator grants, no-store, injected Worker storage, log windows and zero browser provisioning.

The newer full Unlock gate passes typechecking, web build and native agent build. Its test phase retains **510 passes / five skips / two failures**: an extra delivery `reason` in `runtime.test.ts` and a safe fallback reply replacing an empty expected reply in `production.test.ts`. These unrelated delivery/reply expectations were not changed to make this work green. Interactive Chromium tests were skipped; no visual/keyboard browser pass is claimed while the earlier permission gate remains unresolved. The graph uses only recorded metadata and does not make a live pointer-availability claim.

This follow-up makes no paid-provider or answer-accuracy claim and does not alter the older benchmark reports. See [recorded graph verification](../benchmarks/results/browser-graph-integration.json) for final checks and source hashes.

## Limits of the evidence

This is local deterministic integration verification, not a production security audit or an answer-quality benchmark. Tests do not require model credentials or paid inference. No personal pointer store, personal Tardigrade log, live production command, or Contract ledger was read or replayed. No deployment, publish, or commit was performed.

The log adapter's remote transport is supplied by the host; no live authenticated Tardigrade HTTP service was connected. Contract interoperability was checked against local wire-shape/serializer source and synthetic exported settlements, not a live native admission flow. Upstream authorization, signatures, revocation, network cancellation, and tenant/process isolation remain host responsibilities.

There is no before/after token-cost claim, large-corpus performance claim, distributed-host verification, physical-erasure claim, or full Contract governance integration. See [architecture.md](architecture.md) for the complete boundaries.
