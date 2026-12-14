import { describe, expect, test } from "vitest";
import { createEngine } from "../src/engineAdapter.ts";

describe("sim-engine-seed-nan", () => {
  test("sim-engine-seed-nan", () => {
    // stub @thenetwork/engine runEngine to capture config.seed
    const engine = createEngine();
    await engine.propose({} as never, { seed: NaN } as never);
    expect(capturedSeed).toBe(1);
  });
});
