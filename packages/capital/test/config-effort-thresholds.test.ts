import { describe, expect, test } from "vitest";
import { resolveCapital } from "../src/config.ts";
describe("capital effort thresholds", () => {
  test("negative thresholds are refused at resolve time", () => {
    expect(() => resolveCapital({ levers: { effortThresholds: [-5, 45, 120] } })).toThrow(/effortThresholds/);
    expect(resolveCapital({ levers: { effortThresholds: [0, 45, 120] } }).levers.effortThresholds[0]).toBe(0);
    expect(resolveCapital().levers.effortThresholds).toEqual([15, 45, 120]);
  });
});
