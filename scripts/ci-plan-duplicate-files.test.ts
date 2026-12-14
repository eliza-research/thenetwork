import { describe, expect, test } from "vitest";
import { plan } from "./ci-plan.ts";

const trigger = { event: "pull_request", ref: "refs/heads/x", baseRef: "develop", draft: false };
const noBrowser = () => new Set<string>();

describe("ci plan duplicate changed files", () => {
  test("a repeated path does not widen the shard plan or inflate the count", () => {
    const repeated = plan(trigger, () => Array(7).fill("packages/capital/test/a.test.ts"), noBrowser);
    expect(repeated.shardSpecs.map(s => s.label)).toEqual(["node 1/1"]);
    expect(repeated.reason).toContain("1 changed file(s)");
    const repeatedCode = plan(trigger, () => Array(6).fill("packages/capital/src/view.ts"), noBrowser);
    expect(repeatedCode.shardSpecs.map(s => s.label)).toEqual(["node 1/1"]);
  });

  test("distinct paths still widen the plan past the thresholds", () => {
    const manyTests = plan(trigger, () => Array.from({ length: 7 }, (_, i) => `packages/capital/test/a${i}.test.ts`), noBrowser);
    expect(manyTests.shardSpecs.map(s => s.label)).toEqual(["node 1/2", "node 2/2"]);
    const manyCode = plan(trigger, () => Array.from({ length: 5 }, (_, i) => `packages/capital/src/f${i}.ts`), noBrowser);
    expect(manyCode.shardSpecs.map(s => s.label)).toEqual(["node 1/2", "node 2/2"]);
  });
});
