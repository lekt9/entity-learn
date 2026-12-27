# Entity Learn

An agent can learn where to **read a result** and how to **check a claim** about that result.

- `learn` saves a trusted command that returns JSON. `query` uses the command or its cached output to find records across sources.
- `verify` learns a small check from independently reviewed examples. It suggests steps you could remove or swap while still passing. A reviewer decides whether those changes expose a mistake.

Use a direct read when one known command answers the question. Use a learned check when a claim depends on several observations, such as whether the requested item arrived and the worker scanned it before shipping.

## Try a check offline

Use Node.js 22.13 or later. The repository includes the built CLI and [sample input](examples/verify.json). From a checkout, run

```sh
node bin/entity-learn.mjs verify < examples/verify.json
```

The example contains two batches of delivery reviews and a new delivery. The first batch teaches two conditions. The item must match the request, and the worker must scan it before sending. The second batch shows why each condition matters.

The report says `state: validated` and `verdict: supported`. Look for `{"drop":1}` in `challenges`. The new delivery has the steps `scan, weigh, send`. Skipping the second step would still pass. If the receiver rejects that change, the next replay withdraws the old check. The replacement needs later evidence.

**[Run the correction and see the verdict change](docs/verification.md)** · [Agent instructions](SKILL.md) · [Fabric MCP](docs/verification.md#use-fabric-mcp)

The command reads a single JSON packet from standard input and writes a report. It never executes a recorded step, reads the pointer store or saves a rule. Your application keeps the reviews and supplies them on each replay. A verdict gives no permission to act.

## Install the skill

Point your agent's skill installer at the root of `lekt9/entity-learn` and use the name `entity-learn`. The root [SKILL.md](SKILL.md) uses the bundled command, sample and guide. Keep those files together. A skill install may leave your shell's search path unchanged. From the installed directory you can always run the offline example above.

For a local CLI installation, run `npm pack` from the checkout. Install the resulting tarball as a dependency in your project and use `node_modules/.bin/entity-learn`. Check the installed help for `verify` before relying on an older package.

## Learn and search a source

The source commands use `/bin/zsh`. This example creates a temporary home directory so it cannot run your existing pointers. It removes the sample data on exit.

```sh
(
  set -eu
  demo=$(mktemp -d)
  trap 'rm -rf "$demo"' EXIT
  export HOME="$demo"
  printf '%s\n' '[{"number":76,"title":"Browser timeout","state":"open"}]' > "$HOME/issues.json"
  node bin/entity-learn.mjs learn 'cat "$HOME/issues.json"' --type issue --ttl 60 > /dev/null
  node bin/entity-learn.mjs query --type issue --search timeout
)
```

The result includes `issue.76`, its title, status, source command and data. The learner samples up to five records to infer field names. It accepts an object, an array of records or an object keyed by record ID. Use `--type` to name the source yourself.

**What stays on disk.** The file `~/.agent-org/pointers.json` holds commands, field mappings and cached JSON in plain text. The default cache lifetime is 300 seconds. Expiry triggers a refresh on the next read. A failed refresh can return older data without a warning. Expiry does not delete the saved data. For a time-sensitive decision, confirm the value and its timestamp at the source.

Save only commands you trust to run repeatedly with your account. Keep secrets out of command strings, protect the store and check the output before sharing it. A query can run every matching command.

## Command reference

Prefix these commands with `entity-learn` after installation or `node bin/entity-learn.mjs` in a checkout.

| Command | What happens |
| --- | --- |
| `learn <command> [--type <type>] [--ttl <seconds>]` | Runs the command now and saves a pointer and its result. Use a positive cache lifetime. |
| `query [--type <type>] [--search <text>] [--related]` | Resolves matching sources. Search ranks text with BM25. With `--related`, it resolves **all** sources first and suggests links from shared values. |
| `types` / `pointers` | Lists pointer counts by type or command summaries without running them. |
| `verify < packet.json` | Returns a check, its supporting cases and a verdict for an optional new observation. |
| `render <prompt>` | Produces JSON Lines for the viewer. Try `init` or `search:timeout`. Rendering can query sources. |
| `serve [port]` | Starts the experimental viewer from a source checkout. Default port 3001. Use only in a trusted environment. |
| `bootstrap --dry [--max-sessions <count>]` | Previews recurring commands from local Claude Code session files. Omitting `--dry` can execute historical commands. Review them first. |

## Development

```sh
npm ci --ignore-scripts
npm run check
git diff --exit-code -- bin/entity-learn.mjs
```

The check runs strict type checking for the verifier, rebuilds the CLI and runs the tests. The final command checks that the committed CLI matches the source. With Fabric and Bun installed, `npm run verify:fabric` exercises discovery and a read-only MCP call in a disposable catalog.

The [paper](https://github.com/lekt9/entity-learn/blob/main/paper/entity-learn.pdf) describes pointer replay, cache behavior and the verification model. Its retrieval benchmarks cover the original deployment. The delivery walkthrough uses synthetic reviews. To rebuild the PDF from the repository root, run `pdflatex -no-shell-escape -jobname=entity-learn -output-directory=paper paper/main.tex` three times with the required LaTeX packages installed.

## License

MIT
