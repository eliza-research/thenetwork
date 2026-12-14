import { describe, expect, test } from "vitest";
import { peonProbeText } from "../src/packs/business/copy.ts";

describe("eng-peon-probe-blank-activity", () => {
  test("eng-peon-probe-blank-activity", () => {
    expect(peonProbeText("  ")).toContain("hiring for a role.");
    expect(peonProbeText("a barista shift")).toContain("hiring for a barista shift.");
  });
});
