# Learn a verification check

A delivery system reports success. The receiver gets the wrong item. Which observations would have caught the mistake? Which other steps could disappear without the system noticing?

Run the commands below from a checkout with Node.js 22.13 or later. The bundled CLI needs no install or network connection.

```sh
node bin/entity-learn.mjs verify < examples/verify.json
```

The [sample](../examples/verify.json) contains two batches of three independently reviewed deliveries and a new delivery. The first batch yields two conditions. The item must match the request. Scanning must precede sending. In the second batch, case `d` satisfies both conditions. Cases `e` and `f` each show what goes wrong if one condition is removed.

The check reports `supported` for the new delivery. It also returns `{"drop":1}` among its suggested challenges. The trace would still pass if the worker skipped weighing. Ask the independent reviewer what should happen in that case.

## Replay a correction

The receiver decides that omitting the weighing step makes a delivery invalid. Run the following example to compare the same missing step before review, after the correction and after fresh reviews. The labels here are synthetic. In an application they must come from a separate source of evidence.

```sh
node --input-type=module <<'NODE'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const packet = JSON.parse(readFileSync('examples/verify.json', 'utf8'))
function replay() {
  const input = JSON.stringify(packet)
  return JSON.parse(execFileSync(process.execPath, ['bin/entity-learn.mjs', 'verify'], { input, encoding: 'utf8' }))
}
function report() {
  const { state, verdict, retired } = replay()
  console.log(state, verdict, retired.join(',') || '-')
}
function review(id, values, ok) {
  return { id, values, receipt: { id: 'receipt-' + id, by: 'receiver', ok } }
}

const edit = replay().challenges.find(change => 'drop' in change)
const delivery = packet.probe.values
delivery.steps.splice(edit.drop, 1)
report()

packet.batches.push({ at: 3, producer: 'worker', cases: [review('g', delivery, false)] })
report()

const fresh = { request: 'stone', result: 'stone', steps: ['weigh', 'scan', 'send'] }
packet.batches.push({ at: 4, producer: 'worker', cases: [
  review('h', fresh, true),
  review('i', { ...fresh, result: 'cloth' }, false),
  review('j', { ...fresh, steps: ['scan', 'send'] }, false),
  review('k', { ...fresh, steps: ['weigh', 'send', 'scan'] }, false)
] })
report()
NODE
```

The columns are the rule state, the verdict on the delivery and the case that retired the earlier rule.

```text
validated supported -
draft unknown g
validated contradicted g
```

Case `g` exposes the missing condition. It cannot validate the repair it helped teach. A later successful delivery and three separate failures establish that the item, weighing step and scan order each matter. Rechecking the old delivery demonstrates regression coverage. Measure generalization on separate, later incidents.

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

Inspect `verdict` even when the exit code is zero. A valid report can contain a contradiction or an abstention. Without a probe, the verdict stays `unknown`. A different scope or contract gives `reason: different-route`. Any missing condition makes the verdict unknown even if another condition fails. Malformed input exits nonzero and writes a diagnostic to standard error.

## What it searches

The first batch with a unique shortest conjunction freezes a candidate. Each condition must hold on all successes and exclude at least one failure. The search compares like-typed numbers or strings for equality or difference, tests booleans, checks list membership and tests whether a sequence stayed constant. It considers order when a failure shows the reverse order. A missing endpoint in a complete trace fails an order check. If both endpoints occur but either repeats, the order is ambiguous. A stability check needs at least two observations.

The search starts with the failure that has the fewest explanations. It remembers the best ways to cover each remaining set of failures. A later reviewed case with a conflicting outcome or missing required observation retires the candidate. A probe alone never changes the rule. Replaying the same packet yields the same report.

Validation tests each condition against the simpler version that omits it. It gives no guarantee against a different shortcut, an unseen error or a dishonest producer. Compare against direct lookup and existing checks on later work before reuse. A verdict grants no authority to run a command.

The input limit is 262,144 UTF-16 code units, 32 batches, 128 cases and 24 fields per observation. Strings are nonempty, trimmed and at most 160 code units. Use unique JSON keys and safe integers written without a decimal point or exponent. Lists hold up to 16 strings. Exhausting 50,000 search choices in a fit gives `budget` and no verdict beyond `unknown`.

## Decide whether to reuse a check

Freeze the observations and the proposed rule before collecting new grades. Compare it with the simplest existing check on the same later cases. Record incorrect approvals, incorrect rejections and unknowns separately. A method that always says `unknown` avoids mistakes at the cost of answering nothing.

Keep multiple edits of the same incident together. An independent grader can reject a suggested trace edit even if the rule would accept it. Include that result in a later teaching batch. A corrected rule still needs new evidence before reuse. The verifier has no scheduler, storage or enforcement hook.

## Build and check

Use Node 22.13 or newer for the development checks.

```sh
npm ci --ignore-scripts
npm run check
```

To run the correction test on its own, use `node --test --test-name-pattern="the packaged example" tests/verify.test.mjs`.

## Use Fabric MCP

With Fabric and Bun installed, exercise discovery, a read-only binding and a real MCP call in a disposable local database.

```sh
npm run verify:fabric
```

To keep a separate test catalog, pass a directory that does not yet exist. Keep the provider and its source together. Then start the MCP server with that catalog.

```sh
npm run verify:fabric -- ./verify-lab
fabric mcp --db "$PWD/verify-lab/fabric.sqlite"
```

From an MCP client, call `fabric_search` with `{"query":"entity.verify"}`, then call `fabric__entity__verify` with the compact JSON packet as the string `arg0`. Parse the returned `output` as JSON. The operation is read-only. Fabric can still record arguments and results. Use synthetic inputs in the test catalog and respect the host's shorter Text limit. Keep the catalog out of version control.
