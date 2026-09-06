# Memory benchmarks

For the **full Tardigrade ingestion → tools → answering → grading loop**, see [agent-memory benchmarks](agent-benchmarks.md). The results below are the earlier direct-retrieval baseline, not agent answer accuracy.

## Baseline result

We ran the **complete public LoCoMo-10 corpus** through the current `Memory` API: 10 conversations, 5,882 dialogue turns, and all 1,986 questions considered. Of those, 1,533 had eligible, resolvable evidence labels.

**These are evidence-retrieval scores, not official LoCoMo answer accuracy/F1.** There was no answer-generating model, query rewriting, embedding model, or judge. Model calls and API spend were zero. This does not measure the full Tardigrade agent loop.

| Retrieval configuration | Evidence recall | Questions with ≥1 evidence turn | All listed evidence retrieved |
| --- | ---: | ---: | ---: |
| Last 10 turns, irrespective of question | 1.0% | 1.1% | 0.9% |
| BM25 top 1 | 29.9% | 33.1% | 27.8% |
| BM25 top 5 | 49.2% | 54.7% | 45.2% |
| Default memory: top 10, 12 KB | **56.4%** | **62.6%** | **51.6%** |
| BM25 top 20, larger byte budget | 63.4% | 70.3% | 57.9% |
| Three roots only, adjacency ablation | 43.9% | 48.4% | 40.7% |
| Three roots + neighboring turns, 12 KB | 58.1% | 63.5% | 53.9% |

The default byte budget did not omit any top-10 result in this corpus; its scores equal uncapped BM25 top-10 scores. All queries reported `result_budget`, not candidate/byte truncation. The last-10 baseline is intentionally simple, **not a competitive memory-system comparison**.

### Category breakdown

| Category | Scored questions | Default evidence recall | Three roots + neighbors |
| --- | ---: | ---: | ---: |
| Single-hop | 840 | 66.3% | 73.6% |
| Temporal | 321 | 66.8% | 60.9% |
| Multi-hop | 280 | **24.0%** | 19.8% |
| Open-domain | 92 | 28.5% | 22.9% |

Neighbor expansion helps single-hop recall, but allocating fewer root matches hurts the other categories. Its small overall gain is not a reason to change the default; no significance claim is made from these ten conversation clusters. **Only 8.2% of multi-hop questions retrieved all their listed evidence with the default configuration.** Listed evidence may contain redundant support, so that is not equivalent to answer accuracy.

### What to improve next

1. **Candidate selection at scale.** Replace the recent-2,000 preselection with scope-filtered indexed retrieval before applying the candidate budget. Preserve integrity, scope, and response-budget guarantees.
2. **Multi-hop and semantic retrieval.** Evaluate query decomposition, meaningful entity relationships, and hybrid retrieval/reranking. Adjacency alone does not solve multi-hop questions.
3. **End-to-end memory evaluation.** Fix a model and spending limit, generate answers, and run the appropriate LoCoMo/LongMemEval answer metrics. This run does not establish answer correctness or adversarial abstention.

No production retrieval algorithm was tuned or changed during this baseline run. Future changes should be evaluated on a held-out protocol, not repeatedly tuned to these answers.

## Scaling and timing caveat

A separate synthetic suite inserted 100, 1,000, and 5,000 observations, then performed 30 evenly distributed identifier lookups at each size.

| Corpus size | Default 2,000-candidate hit rate | 10,000-candidate hit rate |
| --- | ---: | ---: |
| 100 | 100% | 100% |
| 1,000 | 100% | 100% |
| 5,000 | **40%** | 100% |

At 5,000 records, every default query disclosed `candidate_budget`. The missing older identifiers are a real candidate-selection limitation—not a model error and not silent data loss. An exact `subject` lookup avoids the general corpus cap when the caller already knows that subject.

**The initial timing run was contaminated by host contention. Do not use its latency percentiles as performance guarantees.** After the systems run, the host showed load averages of 48.40/34.63/18.79, only about 1.2 GB available RAM, and fully used 15.9 GB swap. Linux pressure counters also showed substantial memory/I/O stalls. The Cell runtime used the host's temporary-directory configuration, which resolves through `/home/deck/tmp` to an offloaded volume, not necessarily the project's SSD. These conditions were inspected after the run, not continuously sampled per query.

For transparency, the raw timings remain in the reports. LoCoMo default recall measured 34.0 ms p50 / 65.7 ms p95; the later 5,000-record systems sweep had severe outliers, including a 115-second full-corpus read. **A quiet-host run on a specified persistent filesystem is required before drawing throughput/latency conclusions.** Do not explain all slowdown as an engine regression or hide the outliers.

### Less-contended NVMe follow-up

We repeated the **unchanged** systems suite on the project's NVMe filesystem. One-second host telemetry recorded at least 15.1 GiB free RAM and a maximum one-minute load of 5.64, rather than the earlier full-swap condition. This was not a dedicated idle machine; the report and telemetry are retained separately rather than replacing the bad timing run.

| Records | Default candidates: p50 / p95 | Full candidates: p50 / p95 | Default / full hit rate |
| --- | ---: | ---: | ---: |
| 100 | 5.8 / 8.4 ms | 5.3 / 9.0 ms | 100% / 100% |
| 1,000 | 53.2 / 70.9 ms | 50.5 / 71.3 ms | 100% / 100% |
| 5,000 | 108.3 / 152.5 ms | 235.3 / 280.0 ms | **40% / 100%** |

The repeated hit rates confirm the candidate-selection issue independently of timing noise. Full-corpus scanning recovers the older records, but takes more work. These are 30 synthetic queries per size/configuration—not universal production percentiles. See [`systems-nvme.json`](../benchmarks/results/systems-nvme.json) and its [host telemetry](../benchmarks/results/systems-nvme-host-telemetry.json).

The LoCoMo databases occupied 17.06 MiB after closing, for 1.30 MiB of admitted JSON payloads. Small-turn receipts, the journal, projections, and SQLite indexes dominate storage; content addressing is not a claim of negligible overhead. Ingestion used individual public `remember` calls and FULL-synchronous SQLite, not an unreported bulk-load shortcut.

## Reproduce

Run from a Git checkout, with Node 22.13+ supporting `--experimental-strip-types` and Bun for tests. This run used Node **24.18.1** on an AMD Custom CPU 1772 Linux host. Benchmark sources are repository tooling, not runtime package dependencies.

```sh
npm ci
npm test
npm run bench:fetch
npm run bench:memory -- --out benchmarks/runs/locomo-local
npm run bench:memory -- --suite systems --out benchmarks/runs/systems-local
```

For a systems run with one-second host telemetry and a fresh output directory on a filesystem you choose:

```sh
npm run build
node benchmarks/measure-host.mjs benchmarks/runs/systems-with-telemetry
```

`bench:fetch` explicitly downloads the pinned public file and verifies its SHA-256. It reads no API credentials. The benchmark runner itself is offline. Output paths must be fresh: existing result/store directories are refused rather than mixed into a later run.

A quick smoke run, **not a full benchmark**:

```sh
npm run bench:memory -- --conversations 1 --questions 5 --out benchmarks/runs/smoke-local
```

Direct CLI runs retain:

- `report.json`: configurations, counts/exclusions, question/conversation/category aggregates, source fingerprints, timings, and storage measurements.
- `questions.json`: per-question indices, evidence IDs, retrieved IDs, scores, and exclusions; no answers are passed to retrieval.
- `stores/`: isolated benchmark SQLite files.

The optional [`benchmarks/memory.cell.yaml`](../benchmarks/memory.cell.yaml) runs the same driver and exports the aggregate `result.json` plus a Cell manifest. Build the library first. Supply an input **file** containing `{"config":{"suite":"locomo","dataset":"/absolute/path/to/locomo10.json"}}` to `cell/run.py run`; use `{"config":{"suite":"systems"}}` for scaling. Its working-directory artifacts are managed by the Cell runtime; use direct CLI mode when you need a retained per-question/store directory.

The checked-in reports are [`locomo10-baseline.json`](../benchmarks/results/locomo10-baseline.json) and [`systems-baseline.json`](../benchmarks/results/systems-baseline.json), with their Cell manifests alongside them. Every recorded source-file digest was checked against the worktree after the run. Do not edit measured values in those reports when changing the implementation; generate a new run.

## Evaluation protocol

- **Pinned dataset:** `snap-research/locomo`, revision `3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376`, `data/locomo10.json`.
- **SHA-256:** `79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4`.
- **Admission:** one dialogue turn per episode; source text, speaker, session date, and supplied BLIP image caption. No image downloading or multimodal model. No answers, annotated event summaries, generated observations, or generated session summaries are indexed.
- **Graph:** previous/next turn in the same session, built before evaluating questions. No gold-evidence edges or question-conditioned links.
- **Scope:** separate database and scope per conversation, never a pooled cross-conversation oracle.
- **Queries:** original question text. No model-based rewriting, stopword tuning, or answer-derived expansion.
- **Metrics:** evidence recall = unique retrieved gold IDs / unique gold IDs, averaged per question; hit rate = any gold ID; full coverage = all listed gold IDs; MRR = reciprocal rank of the first gold ID. Conversation-macro and category means are also reported.
- **Exclusions:** 446 adversarial questions are not scored as retrieval targets, four have no evidence, two refer to absent turns, and one has malformed evidence. A question with any unresolved gold reference is excluded entirely, not scored against an easier partial gold set.
- **Repairs:** seven scored questions required syntax-only normalization (separators, an extra colon, leading zeros, or duplicate references). No missing evidence was guessed or changed in the downloaded dataset.
- **Verification:** benchmark tests cover answer leakage, source-only adjacency, evidence repair/exclusion, scoring, aggregation, duplicate IDs, and foreign-result rejection. The complete suite has 46 passing tests at this baseline.

This is one public retrieval benchmark plus a synthetic systems probe. It is **not** a LongMemEval run, an official LoCoMo leaderboard result, or a comparison against Mem0/Zep/other memory products. It does not benchmark correction/revocation behavior; those remain covered by the existing correctness tests.

## Attribution and legacy scripts

LoCoMo is from Maharana et al., *Evaluating Very Long-Term Conversational Memory of LLM Agents* (2024): [repository](https://github.com/snap-research/locomo), [paper](https://arxiv.org/abs/2402.17753). Its data license is **CC-BY-NC-4.0**; ensure your use satisfies that license. The corpus is downloaded into ignored `.cache/`, not redistributed with this package.

The old `paper/benchmarks/` scripts target 0.1 and can invoke live sources or paid APIs. They were **not run**. Inspection found and removed a hardcoded API-key fallback in the old vector benchmark. If that credential is still active, its owner should rotate it; removing a fallback does not remove it from Git history.
