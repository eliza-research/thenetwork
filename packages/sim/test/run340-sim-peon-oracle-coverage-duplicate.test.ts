import { describe, expect, test } from "vitest";
import { PeonOracle } from "../src/apps/peon/oracle.ts";

describe("sim-peon-oracle-coverage-duplicate", () => {
  test("sim-peon-oracle-coverage-duplicate", () => {
    const oracle = new PeonOracle({ candidates: [], jobs: [], companies: [], sealed: new Map() } as never, 1); const cand = { stated: { skills: { sql: 0 } } } as never; expect(oracle.claimedCoverage(cand, { must: [{ skill: "sql", min: 2 }, { skill: "sql", min: 0 }] } as never)).toBe(0);
    expect(oracle.claimedCoverage(cand, { must: [] } as never)).toBe(1); expect(oracle.claimedCoverage({ stated: { skills: { sql: 3 } } } as never, { must: [{ skill: "sql", min: 2 }] } as never)).toBe(1);
  });
});
