# Full Tardigrade agent-memory benchmark

**Initial smoke: GLM 5.3 Flash / Codegraff on 2026-09-06; both cases remained incomplete, with no memory-backed answers.** The [completed repair run](#repair-result) below is a separate, authorized attempt; initial failures are not overwritten. The $5 combined authorization was not exhausted. The initial PersonaMem attempt exposed a timeout/cancellation hang and is retained. After an offline fix, the same cases were started once in fresh stores with prior uncertain spend deducted from the available budget; no sample was replaced. A seven-case LongMemEval pilot and a separate one-case cached PersonaMem smoke are prepared. The seven-case PersonaMem capability pilot stopped on **Hugging Face HTTP 429** for additional histories; it was not silently reduced to the smoke. Preparation manifests/status are in `benchmarks/results/agent-*.json`. The previous [LoCoMo results](benchmarks.md) measured retrieval only; they are not results for this experiment.

## Live smoke result

[Machine-readable report](../benchmarks/results/agent-codegraff-smoke.json). One fixed case per dataset, **not a representative accuracy evaluation**:

| Revised attempt | Completed history chunks | Accepted memory writes | Model requests | Case wall time | Outcome |
| --- | ---: | ---: | ---: | ---: | --- |
| PersonaMem-v2 | 1 / 20 | 8 | 11 | 7m 24s | 90-second inference timeout during chunk 2 |
| LongMemEval-S | 13 / 81 | 34 | 71 | 24m 44s | 90-second inference timeout during chunk 14 |

Neither run reached the `memory-only` or `memory` answer phase. Their accuracy is **unavailable**, not a measured 0%. Both no-memory controls were graded incorrect; the LongMemEval judgment used the custom GLM judge, not reference GPT-4o.

The live traces do show useful plumbing: 42 accepted writes, including four corrections; 16 archived input chunks; and 36 recall calls returning memories written in earlier threads. LongMemEval also retained two rejected stale-head corrections, one rejected `dependsOn` schema error, and one recoverable generated-code `TypeError`. Memory-store SQLite integrity checks passed. These facts do not establish the semantic correctness of everything the ingester wrote.

The initial PersonaMem attempt made two additional model requests before an operator stop. An offline unfinished-SSE fixture reproduced a native Tardie 0.5 cancellation hang: canceling one response-tee branch could await the abandoned branch indefinitely. The benchmark now enforces a separate Effect deadline and wire-level idle/byte bounds; **60 tests pass**. The initial attempt, its uncertain charge, both fresh failures, telemetry, and hash-verified historical source snapshots remain under `benchmarks/runs/agent-codegraff-smoke-v{1,2}`.

**Total accounted: $0.092639 of $5 authorized**, across 84 requests. This comprises $0.057004 from reported token usage and $0.035635 retained for three requests with unknown usage—not a reconciled provider invoice. Reported usage totals 549,011 input and 63,312 output tokens; unknown requests are excluded from those token totals. Ingestion cost is unamortized. Five-second host samples showed at least 11.0 GiB available RAM and maximum one-minute load 5.89; this was not an idle dedicated host.

### Repair result

After authorization to fix the failures, one repair candidate uses the **same selected cases, complete chunks, model, output ceilings and grading**. Its [predeclared repair plan](../benchmarks/results/agent-codegraff-repair-plan.json) prioritizes completion, not pilot answer scores. It makes three focused changes:

- Documents actual return shapes (`get`/`history` return hits; `refresh.observations` contains strings) and guides ingestion toward one bounded read batch, one write batch, and a short completion. No tool policy forces notes, silently skips history, or supplies gold-derived facts.
- Sets explicit `requestTimeoutMs: 300000` and a 180-minute case allowance. Token/dollar caps, wire idle limits, sandbox bounds and no-retry behavior remain. The default request deadline remains 90 seconds for other configurations.
- Frames SSE through its complete `[DONE]` event, preserving usage after `finish_reason` but not waiting for an HTTP connection to close. The ledger records only timing, byte/event counts, content/reasoning/tool-argument character counts, and whitelisted finish reasons—never raw reasoning or response text.

**Both full smokes completed**, with native exit codes zero and all arms graded. The [repair report](../benchmarks/results/agent-codegraff-repair.json) preserves the unfavorable results:

| Dataset (one case each) | Ingested | No memory | Frozen memory | Memory + log access | Wall time | New accounted USD |
|---|---:|---:|---:|---:|---:|---:|
| PersonaMem-v2 text/32k | 20/20 | 0/1 | 0/1 | 0/1 | 55m 21s | $0.065899 |
| LongMemEval-S | 81/81 | 1/1 | 0/1 | 0/1 | 100m 58s | $0.143860 |

This fixes **execution completion, not memory answer quality**. PersonaMem's log-capable answer also violated the letter-only format; its stated B choice was wrong anyway. LongMemEval's selected case requires abstention: both memory arms inferred a university from related conference/thesis memories rather than declining the undergrad-project question. The custom GLM judge marked them incorrect; the no-memory control abstained correctly. These are two pilot cases, not population accuracy, a reliable effect estimate, or reference-judge results.

The repair made 341 physical requests with known usage and no model-request timeout. **Twelve valid requests exceeded the old 90-second limit**, up to 168.36 seconds. It accepted 210 memory writes, including 17 corrections, and archived 105 receipts across 101 chunks. Preserved errors include four rejected writes, one source-call schema/dispatch rejection, one recovered generated-code syntax error, and two recovered five-second sandbox deadlines during LongMemEval ingestion. Receipt acceptance is not a semantic truth audit.

Across **all attempts**, accounting is **$0.30239845**: $0.26676325 known-usage accounting plus $0.0356352 retained reservations for the three earlier uncertain requests. There were 425 physical requests overall; reported usage totals 2,245,340 input and 393,451 output tokens, excluding those unknown requests. This is not a reconciled provider invoice. No further paid run was started.

All 46 archived source files match their recorded hashes; 15 copied SQLite stores passed integrity checks. The credential scan found no key in 239 retained files. Host telemetry remains available: minimum available memory was 7.57/8.02 GiB and maximum one-minute load 7.24/16.71 for PersonaMem/LongMemEval. Timings include contention and are not dedicated-host performance claims.

A post-run audit also found that the `memory` answer thread used `memory.sqlite` for its Tardigrade log, adding separate `events`/`workspace` tables to the primary store **after both answer checkpoints had been cloned**. These were not indexed observations, but the reported primary database sizes include log overhead. The working-tree fix prefixes answer/judge log filenames and tests that the primary store contains no thread tables. That naming fix was verified offline, not retroactively applied to the measured run. Normal test discovery/typechecking now exclude archived run copies; the final scoped gate passes **72 tests / 453 expectations**.

The rerun lives in `benchmarks/runs/agent-codegraff-repair-v3`. Its workspace keeps the hash-verified prior memory core isolated from a separate in-progress storage/Cloudflare refactor. It allocates $1.40 and $3.40; together with prior accounted spend this is **$4.892639**, below the original $5 authorization. No production retrieval defaults were tuned and no live held-out/generalization claim is made.

## Why these benchmarks

| Benchmark | Published task | This adapter |
| --- | --- | --- |
| [LongMemEval](https://arxiv.org/abs/2410.10813), Wu et al., ICLR 2025 | Persistent personal-assistant memory: extraction, cross-session reasoning, time, updates, abstention | Cleaned **S**, all 500 cases supported, including 30 abstention cases |
| [PersonaMem-v2](https://arxiv.org/abs/2512.06688), Jiang et al. | Inferring implicit user preferences and producing personalized responses | Official **text / 32k / benchmark** split, 5,000 four-option questions |

LongMemEval has six question-type labels for its five memory abilities: single-session user, assistant, and preference questions, multi-session reasoning, temporal reasoning, and knowledge updates. Abstention is additionally identified by `_abs` in the evaluator-only question ID.

PersonaMem-v2 goes beyond factual recall. The downloaded benchmark has seven `pref_type` strata: stereotypical, anti-stereotypical, neutral preferences, therapy background, health/medical conditions, sensitive information, and requests to forget. Its personas and sensitive details are synthetic; the dataset warns about possible bias and generation errors.

We also reviewed [PersonaMem v1](https://arxiv.org/abs/2504.14225) and [LongMemEval-V2](https://arxiv.org/abs/2605.12493). The former is superseded here by the implicit-preference dataset. The latter targets web/enterprise environment experience with multimodal trajectories, not primarily personal conversation memory. Neither is claimed as an executed benchmark.

### Pinned sources

- LongMemEval evaluator: [`9e0b455f4ef0e2ab8f2e582289761153549043fc`](https://github.com/xiaowu0162/LongMemEval/tree/9e0b455f4ef0e2ab8f2e582289761153549043fc).
- [Cleaned LongMemEval data](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/tree/98d7416c24c778c2fee6e6f3006e7a073259d48f): revision `98d7416c24c778c2fee6e6f3006e7a073259d48f`, MIT. `longmemeval_s_cleaned.json`: 277,383,467 bytes, SHA-256 `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442`.
- [PersonaMem-v2 data](https://huggingface.co/datasets/bowen-upenn/PersonaMem-v2/tree/0622e56d1cc6f1bc990a5100a6ec4022a60e66a6): revision `0622e56d1cc6f1bc990a5100a6ec4022a60e66a6`, CC-BY-4.0. `benchmark/text/benchmark.csv`: 42,426,457 bytes, SHA-256 `95f2a8a324aab7baf2af937feae12731369e2abf7cad5ab3e170594cb25a3e52`.
- PersonaMem-v2 implementation reviewed at [`dd52429f83ced4394be46c3849186a423942b2a5`](https://github.com/bowen-upenn/PersonaMem-v2/tree/dd52429f83ced4394be46c3849186a423942b2a5), including its inference code and `MemAgent/data/data_preprocess.py`.

PersonaMem history filenames must match the CSV exactly. The repository contains multiple timestamped versions for individual personas; picking a similarly named file is wrong. The preparer resolves each selected path at the pinned revision, verifies its Git blob/LFS digest, and records its SHA-256. It never downloads raw persona/answer-snippet files. Dataset bytes remain in ignored local caches, not the package.

## The actual loop

`benchmarks/agent/loop.ts` assembles `agentRuntime`, `codeModeFor`, budgets, `memoryPackage`, and a WASM-isolated sandbox on the installed **Tardie 0.5.0 / Effect 4 / Bun 1.4** host. In live mode, `tardie/model` performs real streaming inference. There is no scripted retrieval policy or canned answerer in the live runner.

For each selected question:

1. Run a **no-memory control** in its own Tardigrade thread/database.
2. Start an empty personal memory. Deliver historical conversation chunks to fresh ingestion threads in order. The model can recall, remember, correct, forget, and explicitly refresh approved sources. **No future question, answer, preference annotation, or gold evidence ID is given to the ingester.** A completed ingestion turn does not imply a successful write: the model can choose not to store anything.
3. Register each delivered input as a `tardigradeLogSource`, backed by public host log reads. The selected window is the first event, containing that chunk's input. Later model/tool-result events are not recursively imported. Window coverage remains explicit.
4. Checkpoint SQLite WAL and verify that checkpointing succeeded. Clone the memory separately for each answer arm:
   - **`memory-only`**: read the frozen memory checkpoint; no additional log refresh grants.
   - **`memory`**: the same checkpoint, plus explicit refresh grants for prior ingestion logs. This is the full memory-plus-logs composition.
5. Ask the question in fresh answer threads. Question-time refreshes cannot change the ingestion checkpoint or the other arm. Answer and judge threads are never registered as ingestion sources.
6. Grade each answer, keeping failures, unanswered questions, malformed outputs, and budget stops visible.

The same configured reader is used for ingestion and all answer arms. PersonaMem's four options are shown **only when answering**, never during ingestion. Presenting the correct option among shuffled alternatives is part of MCQ evaluation, not giving the model its label.

### Causality and protocol choices

- **Chronology:** 211 of the 500 cleaned LongMemEval haystacks are not ordered by date. We stably sort sessions by their supplied timestamps before online ingestion. All 500 cases passed offline schema/date validation; nothing was excluded for retrieval failure or abstention.
- **Supplied profiles:** PersonaMem-v2 histories begin with a generated persona system message. We omit it and all profile, preference, answer-snippet, and distance annotations. This follows the repository's **MemAgent memory preprocessing**, which also removes the initial system message. It differs from the frontier-model long-context path that passes the supplied profile through.
- **Chunking:** Pack approximately 10,000 serialized characters within each LongMemEval session, or through the ordered PersonaMem history. Oversized messages are explicitly split into numbered parts; no source characters are dropped. Roles and dates survive. Fresh working context is used for every chunk.
- **State:** This is the entity-learn memory system, not a reproduction of the paper's trained MemAgent or fixed-size summary algorithm. Persistent receipt/log storage grows with history; per-call retrieval and execution are bounded. `memory-only` may contain raw episodes the ingester explicitly chose to archive; it is not necessarily abstract notes only.
- **Cold start:** Each question currently re-ingests its complete history independently. Repeated PersonaMem personas are **not amortized across questions**. This avoids answer contamination but costs more than a per-person shared checkpoint. Report ingestion costs separately; do not market them as optimized warm-user costs.
- **Sampling:** Default sampling is deterministic task-category round-robin after hash ordering. A fixed hash partition separates pilot and held-out inputs. PersonaMem partitions by persona; LongMemEval groups the answerable/`_abs` variants by base question ID. This is not a guarantee of disjoint filler conversations or freedom from model pretraining contamination. A stratified pilot is not a representative full-dataset score.
- **Model context:** Input and tool-result render caps are 65,536 characters. Oversized input/grade prompts are refused before inference; the request cost gate also refuses excessive context rather than silently deleting history. Automatic compaction is not mounted. There are eight execute-call grants per turn, plus the independently configured model-call ceiling.

Freeze the preparer, prompts, model versions, budgets and sample before looking at answers. Use the pilot to debug the harness; do not repeatedly tune on held-out answer scores.

## Grading and reporting

**LongMemEval:** category-specific official rubric wording, including temporal off-by-one tolerance, updated-answer handling, personalization, and abstention. The reference evaluator uses `gpt-4o-2024-08-06`, temperature 0, and ten output tokens. The default `judgeProfile: "reference"` requires those settings. Other models or larger reasoning budgets require explicit `judgeProfile: "custom"`; both profiles retain temperature 0, one judge call, and the same rubric and yes/no parser. Plans and reports disclose the profile/model/output allowance. Custom-judge scores are not reference GPT-4o judge scores. Our judge runs through Tardigrade, adding its system wrapper. Only an unambiguous yes/no is accepted; malformed judgments are marked ungraded rather than using the upstream loose substring test. This is not a byte-identical invocation of the upstream evaluation script. Prompt attribution is in `benchmarks/agent/NOTICE.md`.

**PersonaMem-v2:** deterministic SHA-256 option permutation and exact A–D grading. This replaces the inference script's process-randomized Python `hash()` seed. Optional parentheses/punctuation are tolerated; any explanation is an invalid format and scored incorrect, even if it opens with a letter. No paid judge is needed. Open-ended and multimodal evaluations are not implemented.

Each run retains:

- Fixed selection, input digest, source receipts, reader/judge settings, package/source hashes, runtime and initial host information.
- Durable Tardigrade SQLite logs plus JSON traces: model calls, generated code, package calls/results, completion/failure events, and usage.
- Per-case ingestion/answer/grade timings, tool counts, code errors, store sizes, and checkpoints. Per-turn timing excludes host setup; case wall time includes orchestration and all arms/judges. Aggregate timing includes failed attempts and uses nearest-rank percentiles.
- Answer accuracy **over graded outputs**, answer/grade counts, and a conservative correct/selected fraction retaining unrun/failed cases in the denominator. Category and abstention breakdowns are separate. Paired full-memory wins/losses use only pairs with both judgments.
- `*-hypotheses.jsonl` in LongMemEval's `{question_id, hypothesis}` shape. Do not run an upstream scorer on a partial file and present its denominator as all 500 questions.

Partial runs exit nonzero. There is no confidence/significance claim from a tiny pilot, no production latency guarantee, and no direct leaderboard comparison across differing readers or resource allowances. LLM judges are imperfect and can be affected by answer wording or prompt injection; they are not ground truth proofs.

## Spending and isolation

**Default command mode is offline preview.** No provider credentials are read and no model call occurs without `--execute`.

The config names environment variables, never secret values. The runner supports **OpenAI-compatible chat-completions endpoints**; other provider protocols require a supported gateway or another adapter. The example model/rates are illustrative, not authorization or a verified current quote.

Before every physical HTTP request, the ledger durably reserves the configured input/output ceiling at the operator-supplied prices. Request bytes plus 8,192 framing units must fit the conservative input-token allowance; this is deliberately not advertised as exact tokenization. A successful response with both positive token counters can release the excess reservation, charging at least the configured full token rates and any larger provider-reported cost. Missing/zero counters and uncertain failures keep the whole reservation. Token or price overruns halt further calls. Redirects and extra internal HTTP retries are refused.

`maxUsd` is **per invocation**. Divide an authorized combined budget between datasets rather than spending the whole amount on each. The large preview ceiling is a worst-case reservation bound, not an expected bill. Prices/usage can be wrong or change: use a **provider-side spending limit** too. Exhausting the cap may leave a case ungraded; that is retained, not dropped.

Generated JavaScript runs in a separate QuickJS WASM realm, not Tardigrade's plain async-function test sandbox. It receives only JSON values and approved package-call proxies: no host filesystem, process, imports, network, answer files, or credentials. Each code execution has a 64 MiB JS heap limit, a five-second deadline, bounded output, and at most 64 package calls. Clock/randomness are pinned to recorded dispatch data. Issued package calls are drained before a normal sandbox settlement; unfinished package calls prevent a turn from being considered complete. This is a tested capability boundary, not a formal security audit of QuickJS or the OS.

The overall deadline defaults to 60 minutes. A separate Effect deadline bounds each inference even if the native adapter stalls during response-tee cancellation: 90 seconds by default, or an explicitly recorded `requestTimeoutMs` between 30 seconds and ten minutes. First-byte and idle deadlines are 30 seconds on **raw wire bytes**, so reasoning-only deltas count as activity; native semantic-delta limits use the full configured inference allowance. Responses are capped at 32 MiB and individual SSE events at 1,048,576 decoded characters before native capture. The plan records request bounds and fingerprints the framing implementation. Interrupted attempts retain their full reservation even if partial positive usage reaches the ledger; larger bills available to the ledger are still accounted. Usage lost on canceled streams remains unknown and needs provider-side reconciliation. Signals stop future calls and abort in-flight requests while retaining uncertain spend. Outputs must be fresh: the benchmark does **not** automatically resume crashed runs or promise provider-side exactly-once billing. Core Tardigrade/memory replay guarantees are tested separately.

Logs and artifacts can retain historical data even when memory suppresses a subject. The forgetting-related MCQs test assistant behavior, **not physical erasure**. No personal logs or production stores are used.

### Codegraff / GLM 5.3 Flash

[`config.codegraff.example.json`](../benchmarks/agent/config.codegraff.example.json) uses `https://gateway.codegraff.com/v1`, `glm-5.3-flash`, and the environment variable `CODEGRAFF_API_KEY`. No credential is stored in the example. The [Codegraff model catalog](https://codegraff.com/docs/models) publishes $0.075/M input and $0.25/M output tokens ($0.015/M cached input); our conservative ledger uses uncached rates. Its [gateway contract](https://codegraff.com/docs/gateway) documents OpenAI Chat Completions. This is an alias, not a dated model snapshot; verify prices before execution. Live authentication, streaming, and tool dispatch have now succeeded with an environment-bound key; this does not establish benchmark accuracy.

[Z.AI documents mandatory thinking for GLM 5.3 Flash](https://docs.z.ai/guides/capabilities/thinking-mode). The example therefore gives reader and custom judge 8,192 output tokens, including reasoning, rather than the reference judge's ten-token ceiling, and an explicit five-minute request deadline. It sends no reasoning-effort override. The live smoke tests compatibility and adequacy of that allowance; malformed/unfinished results remain failures, not silently retried with different settings. PersonaMem remains deterministic MCQ grading, with no model judge.

The example's `$5` is illustrative **per invocation**, not spending authorization. For a two-dataset smoke authorized at $5 total, use separate configs whose caps sum to at most $5. Live invocations use separately recorded approved configurations, not the example's full cap on each dataset.

## Run it

From the repository root, install dev dependencies. Python 3 stdlib, Bun, and the installed Tardie version are required; no Python packages are needed. QuickJS is a benchmark-only dev dependency and does not change the core package's runtime dependencies.

```sh
npm ci
npm test

# No models: fetch pinned public data and freeze a capability-stratified pilot.
npm run bench:agent:prepare -- --dataset longmemeval-s --limit 7 \
  --out benchmarks/runs/my-lme-plan --fetch
npm run bench:agent:prepare -- --dataset personamem-v2-text-32k --limit 7 \
  --out benchmarks/runs/my-persona-plan --fetch

# Review/edit a config: reader snapshot, judge, verified prices, and authorized budget.
# Credentials belong in the named environment variable, not the JSON or chat.
npm run bench:agent -- --plan benchmarks/runs/my-lme-plan \
  --config benchmarks/agent/config.example.json

# ONLY after explicit model/spending authorization:
npm run bench:agent -- --plan benchmarks/runs/my-lme-plan \
  --config /path/to/approved-config.json --out benchmarks/runs/my-live-lme --execute
```

Use `--limit 1` for an initial live plumbing smoke, not a benchmark conclusion. For the Codegraff repair profile, pass `--minutes 180` to both preview and execution alongside the five-minute request deadline in its config. `--minutes` bounds the whole invocation, not each case in a multi-case plan; the repair uses one case per invocation. Increasing the per-request deadline alone does not change the default 60-minute overall limit. Use `--split heldout` for held-out work. Full datasets require `--split all --limit 500` or `--split all --limit 5000`; do not attempt those before a pilot establishes real ingestion cost. Invalid/missing histories stop preparation instead of becoming silent exclusions.

The optional `benchmarks/agent/live.cell.yaml` invokes the same live CLI once per explicitly authorized job, checks prior ledgers plus new allocations against the combined authorization, and retains failure reports and five-second host telemetry. It does not retry failed jobs. Its configuration must name `root`, a fresh batch `out`, `execute: true`, `authorizedTotalUsd`, `minutes`, `priorLedgers`, and `jobs` (`name`, `plan`, `config`); credentials remain in the environment. Do not use Cell's double-fire `check` on paid jobs.

The optional `benchmarks/agent/verify.cell.yaml` wraps the same offline `npm test` gate. It does not authorize models and is not a second agent scheduler. Tests exercise the native inference adapter against synthetic SSE responses, including real tool writes/corrections, cross-thread recall, archive reads, grading, budget rejection, and a SQLite WAL snapshot regression. **Fixture-provider success is plumbing evidence, not answer accuracy.**
