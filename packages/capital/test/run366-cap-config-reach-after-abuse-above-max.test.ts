import { describe, expect, test } from "vitest";
import { DEFAULT_CAPITAL, capitalConfigProblems } from "../src/config.ts";

describe("cap-config-reach-after-abuse-above-max", () => {
  test("cap-config-reach-after-abuse-above-max", () => {
    const cfg = { ...DEFAULT_CAPITAL, levers: { ...DEFAULT_CAPITAL.levers, reach: { ...DEFAULT_CAPITAL.levers.reach, afterAbuse: 20, max: 16 } } };
    expect(capitalConfigProblems(cfg).join(" ")).toContain("afterAbuse");
    expect(capitalConfigProblems(DEFAULT_CAPITAL)).toEqual([]);
  });
});
