import { describe, expect, it } from "vitest";
import { updateExposureDebt } from "../src/policy.ts";
const world = {
  ids: ["__proto__", "a"], minors: new Set(),
  cfg: { thresholds: { byState: { normal: 1 } }, selection: { exposureDebtCap: 5 } },
} as never;
describe("updateExposureDebt record", () => {
  it("keeps a __proto__ member and survives a NaN prior", () => {
    const scored = [
      { eligible: true, score: 1, c: { participants: ["__proto__"] } },
      { eligible: true, score: 1, c: { participants: ["a"] } },
    ] as never;
    const out = updateExposureDebt(world, { a: Number.NaN } as never, scored, []);
    expect(Object.prototype.hasOwnProperty.call(out, "__proto__")).toBe(true);
    expect(out.a).toBeGreaterThan(0);
  });
});
