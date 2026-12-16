import { describe, expect, test } from "vitest";
import { DEFAULT_CAPITAL, capitalConfigProblems } from "../src/config.ts";

describe("cap-config-reach-base-above-max", () => {
  test("cap-config-reach-base-above-max", () => {
    const cfg = { ...DEFAULT_CAPITAL, levers: { ...DEFAULT_CAPITAL.levers, reach: { ...DEFAULT_CAPITAL.levers.reach, base: 20, max: 16 } } };
    expect(capitalConfigProblems(cfg).join(" ")).toContain("levers.reach.base");
    expect(capitalConfigProblems(DEFAULT_CAPITAL)).toEqual([]);
  });
});
