import { describe, expect, test } from "vitest";
import { resolvePlanOptions } from "../src/plans.ts";

describe("sim-plans-capture-partial", () => {
  test("sim-plans-capture-partial", () => {
    expect(resolvePlanOptions({ capture: { checkIn: { base: 0.5 } } } as never)?.capture.checkIn).toEqual({ base: 0.5, slope: 0.35 });
  });
});
