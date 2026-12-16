import { describe, expect, test } from "vitest";
import { ChaosEngine, type ChaosRule } from "../src/chaos.ts";

const rule = (over: Partial<ChaosRule>): ChaosRule => ({
  id: "r1", service: "*", probability: 1, enabled: true,
  fault: { kind: "tcp_drop" }, ...over,
});

describe("ChaosEngine rule window", () => {
  test("a rule is active from its start instant and inactive at its expiry instant", () => {
    const engine = new ChaosEngine();
    engine.upsertRule(rule({ startsAtSimMs: 500, expiresAtSimMs: 1000 }));
    expect(engine.activeRulesFor("resend", "/x", 499)).toHaveLength(0);
    expect(engine.activeRulesFor("resend", "/x", 500)).toHaveLength(1);
    expect(engine.activeRulesFor("resend", "/x", 999)).toHaveLength(1);
    expect(engine.activeRulesFor("resend", "/x", 1000)).toHaveLength(0);
  });
});
