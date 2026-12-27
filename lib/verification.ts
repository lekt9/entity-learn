type Scalar = boolean | number | string;
type Values = Record<string, Scalar | string[]>;
type Observation = {
  id: string;
  values: Values;
  receipt: { id: string; by: string; ok: boolean };
};
type Batch = { at: number; producer: string; cases: Observation[] };
type Route = { scope: string; contract: string };
type Probe = Route & { values: Values; challenge?: string };
type Request = Route & { batches: Batch[]; probe?: Probe };
type Clause =
  | { op: "flag"; field: string; value: boolean }
  | { op: "contains"; field: string; step: string }
  | { op: "before"; field: string; first: string; second: string }
  | { op: "stable"; field: string }
  | { op: "eq" | "ne"; left: string; right: string; type: "number" | "string" };
type Rule = Clause[];
export const MAX_PACKET_CHARS = 256 * 1024;
type Search = { rule: Rule }
  | { reason: "indistinguishable"; conflict: [string, string] }
  | { reason: "ambiguous"; alternatives: Rule[] }
  | { reason: "need-both-outcomes" | "no-fit" | "budget" };

function requireInput(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

function record(value: unknown, allowed?: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && (!allowed || Object.keys(value).every(key => allowed.includes(key)));
}

function name(value: unknown): value is string {
  return typeof value === "string" && value.length <= 160 && value.length > 0 && value === value.trim();
}

function fields(values: unknown): asserts values is Values {
  requireInput(record(values) && Object.keys(values).length <= 24, "expected at most 24 fields");
  for (const [key, value] of Object.entries(values)) {
    const series = Array.isArray(value) && value.length <= 16 && value.every(name);
    requireInput(name(key) && (typeof value === "boolean" || Number.isSafeInteger(value) || name(value) || series),
      "expected booleans, safe integers, nonempty strings or up to 16 step names");
  }
}

function validate(data: unknown): asserts data is Request {
  requireInput(record(data, ["scope", "contract", "batches", "probe"]) && name(data.scope) && name(data.contract),
    "expected scope, contract, batches and an optional probe");
  requireInput(Array.isArray(data.batches) && data.batches.length <= 32, "expected up to 32 batches");
  const ids = new Set<string>();
  let previous = -1;
  for (const batch of data.batches) {
    requireInput(record(batch, ["at", "producer", "cases"]) && typeof batch.at === "number" && Number.isSafeInteger(batch.at)
      && batch.at > previous, "batches must have strictly increasing nonnegative times");
    previous = batch.at;
    requireInput(name(batch.producer) && Array.isArray(batch.cases) && batch.cases.length > 0, "expected producer and cases");
    for (const item of batch.cases) {
      requireInput(record(item, ["id", "values", "receipt"]) && name(item.id)
        && record(item.receipt, ["id", "by", "ok"]), "expected a case id, values and receipt");
      const { id, by, ok } = item.receipt;
      requireInput(name(id) && name(by) && by !== batch.producer && typeof ok === "boolean",
        "expected an independent receipt with a boolean outcome");
      for (const key of [item.id, id]) {
        requireInput(!ids.has(key), "case and receipt ids must be unique");
        ids.add(key);
      }
      requireInput(ids.size <= 256, "expected at most 128 cases");
      fields(item.values);
    }
  }
  if (data.probe !== undefined) {
    requireInput(record(data.probe, ["scope", "contract", "values", "challenge"])
      && name(data.probe.scope) && name(data.probe.contract), "expected an unlabelled, scoped probe");
    fields(data.probe.values);
    const { challenge, values } = data.probe;
    requireInput(challenge === undefined || (name(challenge) && Array.isArray(values[challenge])),
      "challenge must name a sequence in the probe");
  }
}

function test(clause: Clause, row: Values): boolean | undefined {
  if ("field" in clause) {
    const value = row[clause.field];
    if (clause.op === "flag") return typeof value === "boolean" ? value === clause.value : undefined;
    if (!Array.isArray(value)) return undefined;
    if (clause.op === "contains") return value.includes(clause.step);
    if (clause.op === "stable") return value.length < 2 ? undefined : value.every(v => v === value[0]);
    const a = value.indexOf(clause.first), b = value.indexOf(clause.second);
    if (a < 0 || b < 0) return false;
    if (a !== value.lastIndexOf(clause.first) || b !== value.lastIndexOf(clause.second)) return undefined;
    return a < b;
  }
  const left = row[clause.left], right = row[clause.right];
  if (typeof left !== clause.type || typeof right !== clause.type) return undefined;
  return (left === right) === (clause.op === "eq");
}

function* hypotheses(row: Values, bad: Observation[]): Generator<Clause> {
  const keys = Object.keys(row).sort();
  for (const [i, left] of keys.entries()) {
    const value = row[left]!;
    if (Array.isArray(value)) {
      yield { op: "stable", field: left };
      const steps = [...new Set(value)];
      for (const [pos, first] of steps.entries()) {
        yield { op: "contains", field: left, step: first };
        for (const second of steps.slice(pos + 1)) {
          const reversed = bad.some(c => {
            const seq = c.values[left];
            return Array.isArray(seq) && seq.includes(second) && seq.indexOf(second) < seq.indexOf(first);
          });
          if (reversed) yield { op: "before", field: left, first, second };
        }
      }
    } else if (typeof value === "boolean") {
      yield { op: "flag", field: left, value };
    } else {
      for (const right of keys.slice(i + 1)) {
        if (typeof value === typeof row[right]) {
          yield { op: value === row[right] ? "eq" : "ne", left, right,
            type: typeof value === "number" ? "number" : "string" };
        }
      }
    }
  }
}

function fit(cases: Observation[]): Search {
  const good = cases.filter(c => c.receipt.ok), bad = cases.filter(c => !c.receipt.ok);
  if (!good.length || !bad.length) return { reason: "need-both-outcomes" };
  const passes = new Map(good.map(c => [fingerprint(c.values), c.id]));
  for (const c of bad) {
    const pass = passes.get(fingerprint(c.values));
    if (pass) return { reason: "indistinguishable", conflict: [pass, c.id] };
  }
  const options: { clause: Clause; mask: bigint }[] = [];
  const failures = bad.map((_, i) => ({ bit: 1n << BigInt(i), options: [] as number[] }));
  for (const clause of hypotheses(good[0]!.values, bad)) {
    if (!good.every(c => test(clause, c.values) === true)) continue;
    const results = bad.map(c => test(clause, c.values));
    if (results.includes(undefined)) continue;
    const mask = results.reduce<bigint>((m, pass, i) => pass ? m : m | (1n << BigInt(i)), 0n);
    if (!mask) continue;
    for (const f of failures) if (f.bit & mask) f.options.push(options.length);
    options.push({ clause, mask });
  }
  failures.sort((a, b) => a.options.length - b.options.length);
  if (!failures[0]!.options.length) return { reason: "no-fit" };
  const memo = new Map<bigint, number[][]>([[0n, [[]]]]);
  let budget = 50000;
  function cover(remaining: bigint): number[][] | undefined {
    const known = memo.get(remaining);
    if (known) return known;
    const failure = failures.find(f => f.bit & remaining)!;
    const best = new Map<string, number[]>();
    let shortest = Infinity;
    for (const index of failure.options) {
      if (--budget < 0) return undefined;
      const tails = cover(remaining & ~options[index]!.mask);
      if (!tails) return undefined;
      for (const tail of tails) {
        if (tail.length + 1 < shortest) {
          shortest = tail.length + 1;
          best.clear();
        }
        if (tail.length + 1 === shortest && best.size < 2) {
          const path = [...tail, index].sort((a, b) => a - b);
          best.set(path.join(","), path);
        }
      }
    }
    const winners = [...best.values()];
    memo.set(remaining, winners);
    return winners;
  }
  const best = cover((1n << BigInt(bad.length)) - 1n);
  if (!best) return { reason: "budget" };
  const rules = best.map(path => path.map(i => options[i]!.clause));
  return rules.length > 1 ? { reason: "ambiguous", alternatives: rules } : { rule: rules[0]! };
}

function inspect(rule: Rule, values: Values) {
  const results = rule.map(clause => test(clause, values));
  const missing = rule.filter((_, i) => results[i] === undefined);
  const failed = rule.filter((_, i) => results[i] === false);
  const verdict = missing.length ? "unknown" : failed.length ? "contradicted" : "supported";
  return { verdict, missing, failed };
}

function challenges(rule: Rule, values: Values, field: string) {
  const steps = values[field];
  if (!Array.isArray(steps)) throw new Error("expected a sequence");
  const edits: ({ drop: number } | { swap: [number, number] })[] = [];
  const tried = new Set([JSON.stringify(steps)]);
  function accepted(next: string[]) {
    const key = JSON.stringify(next);
    if (tried.has(key)) return false;
    tried.add(key);
    return inspect(rule, { ...values, [field]: next }).verdict === "supported";
  }
  for (let i = 0; i < steps.length; i++) {
    if (accepted(steps.filter((_, j) => j !== i))) edits.push({ drop: i });
    if (i + 1 === steps.length) break;
    const next = [...steps];
    next[i] = steps[i + 1]!;
    next[i + 1] = steps[i]!;
    if (accepted(next)) edits.push({ swap: [i, i + 1] });
  }
  return edits;
}

function replay(input: Request) {
  const history: Observation[] = [];
  const retired: string[] = [];
  const seen = new Set<string>();
  let draft: { rule: Rule; at: number; positiveCase: string | null; witnesses: (string | null)[] } | undefined;
  let failure: Exclude<Search, { rule: Rule }> = { reason: "need-both-outcomes" };
  for (const batch of input.batches) {
    if (draft) {
      for (const item of batch.cases) {
        const { verdict, failed } = inspect(draft.rule, item.values);
        if (verdict === "unknown" || (verdict === "supported") !== item.receipt.ok) {
          retired.push(item.id);
          draft = undefined;
          break;
        }
        if (seen.has(fingerprint(item.values))) continue;
        if (item.receipt.ok) draft.positiveCase ??= item.id;
        if (failed.length === 1) draft.witnesses[draft.rule.indexOf(failed[0]!)] ??= item.id;
      }
    }
    history.push(...batch.cases);
    for (const item of batch.cases) seen.add(fingerprint(item.values));
    if (!draft) {
      const candidate = fit(history);
      if ("reason" in candidate) {
        failure = candidate;
      } else {
        draft = { rule: candidate.rule, at: batch.at, positiveCase: null, witnesses: candidate.rule.map(() => null) };
      }
    }
  }
  const route = { scope: input.scope, contract: input.contract };
  const base = { ...route, retired, verdict: "unknown" };
  if (!draft) return { ...base, state: "deferred", ...failure };
  const { rule, at, positiveCase, witnesses } = draft;
  const report = { ...base, rule, trainedThrough: at, positiveCase, witnesses };
  if (!positiveCase || witnesses.includes(null)) return { ...report, state: "draft", reason: "need-later-evidence" };
  const validated = { ...report, state: "validated" };
  const { probe } = input;
  if (!probe) return validated;
  if (probe.scope !== route.scope || probe.contract !== route.contract) {
    return { ...validated, reason: "different-route" };
  }
  const result = inspect(rule, probe.values);
  if (probe.challenge && result.verdict === "supported") {
    return { ...validated, ...result, challenges: challenges(rule, probe.values, probe.challenge) };
  }
  return { ...validated, ...result };
}

function fingerprint(values: Values) {
  return JSON.stringify(values, Object.keys(values).sort());
}

export function verify(input: string): string {
  requireInput(input.length <= MAX_PACKET_CHARS, "verification input too large");
  let keys = 0;
  const data: unknown = JSON.parse(input, (_, value: unknown) => {
    if (record(value)) keys += Object.keys(value).length;
    return value;
  });
  const tokens = input.replace(/"(?:[^"\\]|\\.)*"/g, "");
  requireInput((tokens.match(/:/g)?.length ?? 0) === keys, "duplicate JSON key");
  requireInput(!/\.|\d[eE]/.test(tokens), "use plain JSON integers");
  validate(data);
  return JSON.stringify(replay(data));
}
