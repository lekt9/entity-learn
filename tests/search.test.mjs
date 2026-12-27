import assert from "node:assert/strict";
import { test } from "node:test";
import { verify } from "../lib/verification.ts";

function fit(values) {
  const cases = values.map((row, i) => ({
    id: "case" + i, values: row, receipt: { by: "auditor", id: "r" + i, ok: i === 0 },
  }));
  return JSON.parse(verify(JSON.stringify({
    scope: "test", contract: "v1", batches: [{ at: 1, producer: "publisher", cases }],
  })));
}

test("compare every nonempty set of failures on three flags with exhaustive search", () => {
  const fields = ["a", "b", "c"];
  const masks = [1, 2, 3, 4, 5, 6, 7];
  const row = mask => Object.fromEntries(fields.map((key, bit) => [key, !(mask & (1 << bit))]));
  for (let subset = 1; subset < 128; subset++) {
    const failures = masks.filter((_, i) => subset & (1 << i));
    const fits = masks.filter(rule => failures.every(mask => rule & mask))
      .map(rule => fields.filter((_, i) => rule & (1 << i)))
      .sort((a, b) => a.length - b.length);
    const winners = fits.filter(fit => fit.length === fits[0].length);
    const result = fit([row(0), ...failures.map(row)]);
    if (winners.length === 1) {
      assert.equal(result.state, "draft");
      assert.deepEqual(result.rule.map(c => c.field), winners[0]);
    } else {
      assert.equal(result.reason, "ambiguous");
      const alternatives = result.alternatives.map(rule => rule.map(c => c.field).join(""));
      assert.equal(new Set(alternatives).size, 2);
      assert(alternatives.every(rule => winners.some(w => w.join("") === rule)));
    }
  }
});

test("stop without a verdict if search runs out of work budget", () => {
  let seed = 123;
  function draw() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  }
  const result = fit(Array.from({ length: 121 }, (_, i) =>
    Object.fromEntries(Array.from({ length: 24 }, (_, j) => ["f" + j, i === 0 || draw() > 0.3]))));
  assert.equal(result.reason, "budget");
  assert.equal(result.verdict, "unknown");
  assert.equal(result.rule, undefined);
});
