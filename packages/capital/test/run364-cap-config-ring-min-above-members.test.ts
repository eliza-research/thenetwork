import { describe, expect, test } from "vitest";
import { DEFAULT_CAPITAL, capitalConfigProblems } from "../src/config.ts";

describe("cap-config-ring-min-above-members", () => {
  test("cap-config-ring-min-above-members", () => {
    const cfg = { ...DEFAULT_CAPITAL, detection: { ...DEFAULT_CAPITAL.detection, ringMinCredits: 20, ringMaxMembers: 12 } };
    expect(capitalConfigProblems(cfg).join(" ")).toContain("ringMinCredits");
    expect(capitalConfigProblems(DEFAULT_CAPITAL)).toEqual([]);
  });
});
