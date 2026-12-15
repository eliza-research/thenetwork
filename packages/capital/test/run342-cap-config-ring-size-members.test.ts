import { describe, expect, test } from "vitest";
import { capitalConfigProblems, DEFAULT_CAPITAL } from "../src/config.ts";

describe("cap-config-ring-size-members", () => {
  test("cap-config-ring-size-members", () => {
    const cfg = structuredClone(DEFAULT_CAPITAL);
    cfg.detection.ringMaxSize = 20;
    expect(capitalConfigProblems(cfg).join(" ")).toContain("ringMaxSize");
    expect(capitalConfigProblems(structuredClone(DEFAULT_CAPITAL))).toEqual([]);
  });
});
