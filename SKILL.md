---
name: entity-learn
description: Reuse trusted JSON source commands, search their results, or check a workflow against independently reviewed examples.
---

# Entity Learn

Choose the smallest operation that can answer the question. Use a known source for a count or status. Use `verify` when the claim depends on several observations or their order.

Use `entity-learn` on the command line or run `node bin/entity-learn.mjs` from the directory containing this file. Start with `node bin/entity-learn.mjs verify < examples/verify.json` to test the installation offline. The [README](README.md) includes a self-contained search example.

## Find a record

1. Inspect `entity-learn types` and `entity-learn pointers` before replaying commands. Pointers contain executable shell commands. Check that each selected command is authorized and read-only.
2. Limit the query to the relevant type where possible. For example, `entity-learn query --type issue --search timeout` ranks matching text with BM25. The `--related` flag resolves all sources, even with a type filter. Treat suggested links as leads.
3. When a source is missing, use `entity-learn learn '<trusted command>' --type issue` only for a command you have inspected and may repeat. It runs immediately using `/bin/zsh`. Prefer an absolute path for local files. Avoid commands that embed secrets, spend money or change state.

The store at `~/.agent-org/pointers.json` contains commands, field mappings and cached JSON. The cache lasts 300 seconds by default. A failed refresh can return older results. Check the source directly before claiming a value is current. Do not share the store or full commands with sensitive data.

## Check a claim

Run `entity-learn verify < packet.json`. Start with the [delivery example](examples/verify.json) and the [replay guide](docs/verification.md). The [Fabric binding](docs/verification.md#use-fabric-mcp) exposes the same read-only operation.

- Keep a separate history per scope and evidence format. Supply completed reviews in time order. Keep related variants together.
- Record only what the worker could observe before review. Obtain outcomes from a separate reviewer or destination. Keep labels and case identifiers out of the values used for learning.
- A new observation belongs in `probe` without its outcome. Use `probe.challenge` to ask for omissions and adjacent swaps that would still pass. Send those proposals to the independent evaluator for grading in isolation. Never execute them against a live account.
- Retain corrections in the next packet. A correction can retire a rule. Its replacement stays a draft until later reviews show why each condition matters.

Report both `state` and `verdict`. A successful exit means the report was produced.

| Verdict | Response |
| --- | --- |
| `supported` | Name the conditions met and the supporting evidence. Keep the original approval boundary. |
| `contradicted` | Show the failed conditions. Recheck the outcome at the destination before claiming success. |
| `unknown` | Withhold the claim. Inspect missing fields, competing rules, scope changes or missing later reviews. |

The caller owns the history and authenticates the reviewer. The verifier neither gathers sessions nor changes future behavior on its own. Keep simpler checks wherever they perform as well on later cases.
