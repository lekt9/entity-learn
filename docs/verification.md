# Learn a verification check

A worker reported success after sending the wrong item. What observation could have caught that mistake?

```sh
node bin/entity-learn.mjs verify < examples/verify.json
```

The [sample](../examples/verify.json) contains two batches of three independently reviewed deliveries and a new delivery. The first batch yields two conditions. The item must match the request. Scanning must precede sending. In the second batch, case `d` satisfies both conditions. Cases `e` and `f` each show what goes wrong if one condition is removed.

The check reports `supported` for the new delivery. It also returns `{"drop":1}` among its suggested challenges. The trace would still pass if the worker skipped weighing. Ask the independent reviewer what should happen in that case.

## Give it a correction

Append a batch for the reviewer's decision and rerun the same command. The following example assumes the reviewer rejected a delivery that skipped weighing.

```json
{
  "at": 3,
  "producer": "worker",
  "cases": [{
    "id": "g",
    "values": {"request":"gold", "result":"gold", "steps":["scan","send"]},
    "receipt": {"id":"r7", "by":"receiver", "ok":false}
  }]
}
```

The old rule leaves service. The new draft requires weighing. Only a subsequent batch can validate that change. The [CLI test](../tests/verify.test.mjs) exercises the full cycle.

## Supply the evidence

Pass a single JSON object on stdin. A host owns the history and supplies it on each call. The command reads no local memory and writes no state.

- Use one `scope` and one versioned `contract` for a task and its evidence format. A probe must match both. When a source or interface changes, start a new history.
- Put completed reviews in `batches`. Group related examples together. Use strictly increasing nonnegative integer times in `at`. Never split variants of one incident across training and validation.
- Each batch has a `producer` and one or more `cases`. Each case has an `id`, a `values` object and a `receipt` with a distinct `id`, reviewer `by` and boolean `ok`. The reviewer must differ from the producer. All case and receipt IDs must be unique across the packet.
- The optional `probe` has `scope`, `contract` and `values`. Keep the expected answer, receipt, identifiers used only for tracking and any information learned later out of `values`. Use comparable scalar readings, boolean observations and complete lists of step names. Omit a field when its evidence is missing. An empty list means a known absence.
- To look for missing checks, set `probe.challenge` to one sequence field. On a supported probe the command proposes single deletions and adjacent swaps that still pass. Interpret each edit independently using zero-based indices in the original list. It never performs an action or assigns a label to an edit.

The host must authenticate the reviewer, bind the scope, preserve the evidence cutoff and keep genuinely separate evaluations apart. The CLI checks structure. A caller can invent IDs, omit a correction or leak the answer into the observations. A successful tool call alone does not establish an outcome.

## Read the result

| Field | Meaning |
| --- | --- |
| `state: deferred` | No usable rule. Inspect `reason`. A tie shows two `alternatives`. Look for a case where they disagree. Opposite outcomes on identical inputs show two case IDs in `conflict`. Find another measurement. |
| `state: draft` | A unique shortest rule fits the earlier batches. It still needs later evidence. |
| `state: validated` | Later observations include a success and a separate failure caught by each condition alone. `positiveCase` and `witnesses` identify those cases in rule order. |
| `trainedThrough` | The last batch used to fit this rule. Exact copies of earlier values cannot earn validation under new IDs. |
| `retired` | The first case in each batch that invalidated the previous candidate. The whole batch then becomes training evidence. |
| `verdict` | A matching, complete probe gets `supported` or `contradicted`. Otherwise expect `unknown`. Check `failed` and `missing` for the conditions involved. |

The command exits successfully when it can return a report, including a contradiction or an abstention. Inspect the verdict. Malformed input exits nonzero.

## What it searches

The first batch with a unique shortest conjunction freezes a candidate. Each condition must hold on all successes and exclude at least one failure. The search compares like-typed numbers or strings for equality or difference, tests booleans, checks list membership and tests whether a sequence stayed constant. It considers order when a failure shows the reverse order. A missing endpoint in a complete trace fails an order check. A repeated endpoint makes its order ambiguous. A stability check needs at least two observations.

The search starts with the failure that has the fewest explanations. It remembers the best ways to cover each remaining set of failures. A later contradiction or missing required input retires the candidate. Replaying the same packet yields the same report.

Validation tests each condition against the simpler version that omits it. It gives no guarantee against a different shortcut, an unseen error or a dishonest producer. Compare against direct lookup and existing checks on later work before reuse. A verdict grants no authority to run a command.

The input limit is 262,144 UTF-16 code units, 32 batches, 128 cases and 24 fields per observation. Strings are nonempty, trimmed and at most 160 code units. Use unique JSON keys and safe integers written without a decimal point or exponent. Lists hold up to 16 strings. Exhausting 50,000 search choices in a fit gives `budget` and no verdict beyond `unknown`.

## Build and check

Use Node 22.13 or newer for the development checks.

```sh
npm ci --ignore-scripts
npm run check
```

With Fabric and Bun installed, exercise discovery, a read-only binding and a real MCP call in a disposable local database.

```sh
npm run verify:fabric
```

To keep a separate test catalog, pass a new directory. Keep the generated provider and its source together. The following commands use that catalog.

```sh
npm run verify:fabric -- ./verify-lab
fabric mcp --db "$PWD/verify-lab/fabric.sqlite"
```

Call `fabric_search` with `{"query":"entity.verify"}`, then call `fabric__entity__verify` with the compact JSON packet as the string `arg0`. Parse the returned `output` as JSON. Fabric records arguments and results. Use synthetic inputs and respect the host's shorter Text limit. Keep the catalog out of version control.
