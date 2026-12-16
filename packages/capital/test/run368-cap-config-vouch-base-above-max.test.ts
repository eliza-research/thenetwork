import { describe, expect, test } from "vitest";
import { DEFAULT_CAPITAL, capitalConfigProblems } from "../src/config.ts";

describe("cap-config-vouch-base-above-max", () => {
  test("cap-config-vouch-base-above-max", () => {
    const cfg = { ...DEFAULT_CAPITAL, levers: { ...DEFAULT_CAPITAL.levers, vouch: { ...DEFAULT_CAPITAL.levers.vouch, base: 9, max: 5 } } };
    expect(capitalConfigProblems(cfg).join(" ")).toContain("levers.vouch.base");
    expect(capitalConfigProblems(DEFAULT_CAPITAL)).toEqual([]);
  });
});
