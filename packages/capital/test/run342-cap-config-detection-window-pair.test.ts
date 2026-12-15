import { describe, expect, test } from "vitest";
import { capitalConfigProblems, DEFAULT_CAPITAL } from "../src/config.ts";

describe("cap-config-detection-window-pair", () => {
  test("cap-config-detection-window-pair", () => {
    const cfg = structuredClone(DEFAULT_CAPITAL);
    cfg.detection.windowDays = 1;
    expect(capitalConfigProblems(cfg).join(" ")).toContain("windowDays");
    expect(capitalConfigProblems(structuredClone(DEFAULT_CAPITAL))).toEqual([]);
  });
});
