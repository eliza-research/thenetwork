import { describe, expect, test } from "vitest";
import { capitalConfigProblems, resolveCapital } from "../src/config.ts";

describe("cap-config-unknown-section-key", () => {
  test("cap-config-unknown-section-key", () => {
    const cfg = resolveCapital() as any;
    cfg.vouch.valueWindowDay = 30;
    expect(capitalConfigProblems(cfg).join(" ")).toContain("vouch.valueWindowDay");
    expect(capitalConfigProblems(resolveCapital())).toEqual([]);
    const cfg2 = resolveCapital() as any;
    cfg2.antiGaming.pairWindowDay = 7; cfg2.levers.vouch.bas = 2; cfg2.vouches = {};
    const problems = capitalConfigProblems(cfg2).join(" ");
    expect(problems).toContain("antiGaming.pairWindowDay");
    expect(problems).toContain("levers.vouch.bas");
    expect(problems).toContain("vouches");
  });
});
