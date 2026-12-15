import { describe, expect, test } from "vitest";
import { PeonOracle } from "../src/apps/peon/oracle.ts";

describe("sim-peon-oracle-payhead-zero", () => {
  test("sim-peon-oracle-payhead-zero", () => {
    const oracle = new PeonOracle({ candidates: [], jobs: [], companies: [], sealed: new Map() } as never, 1); const cand = { truth: { payFloor: 0 } } as never; expect(oracle.payHead(cand, { payMax: 100 } as never)).toBe(0.5); expect(Number.isFinite(oracle.payHead({ truth: { payFloor: 50 } } as never, { payMax: 100 } as never))).toBe(true);
    expect(oracle.payHead({ truth: { payFloor: 100 } } as never, { payMin: 100, payMax: 100 } as never)).toBe(0);
  });
});
