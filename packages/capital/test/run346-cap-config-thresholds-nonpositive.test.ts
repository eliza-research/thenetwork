import { describe, expect, test } from "vitest";
import { capitalConfigProblems, DEFAULT_CAPITAL, resolveCapital } from "../src/config.ts";

describe("cap-config-thresholds-nonpositive", () => {
  test("cap-config-thresholds-nonpositive", () => {
    expect(() => resolveCapital({ levers: { effortThresholds: [-5, 10, 20] } })).toThrow("effortThresholds");
    expect(() => resolveCapital({ levers: { effortThresholds: [0, 10, 20] } })).toThrow("effortThresholds");
    expect(capitalConfigProblems(structuredClone(DEFAULT_CAPITAL))).toEqual([]);
  });
});
