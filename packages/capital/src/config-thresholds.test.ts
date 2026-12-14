import { describe, expect, it } from "vitest";
import { resolveCapital } from "./config.ts";
describe("capital effort thresholds", () => {
  it("refuses negative thresholds", () => {
    expect(() => resolveCapital({ levers: { effortThresholds: [-30, -20, -10] } })).toThrow(/effortThresholds/);
    expect(resolveCapital({ levers: { effortThresholds: [0, 10, 20] } }).levers.effortThresholds).toEqual([0, 10, 20]);
  });
});
