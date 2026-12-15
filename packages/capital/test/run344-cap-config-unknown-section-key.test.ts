import { describe, expect, test } from "vitest";
import { capitalConfigProblems, resolveCapital } from "../src/config.ts";

describe("cap-config-unknown-section-key", () => {
  test("cap-config-unknown-section-key", () => {
    const cfg = resolveCapital() as any;
    cfg.vouch.valueWindowDay = 30;
    expect(capitalConfigProblems(cfg).join(" ")).toContain("vouch.valueWindowDay");
    expect(capitalConfigProblems(resolveCapital())).toEqual([]);
  });
});
