import { describe, expect, it } from "vitest";
import { ChaosEngine, type ChaosRule } from "@vibestack/thenetwork/chaos.ts";

const rule = (partial: Partial<ChaosRule> & Pick<ChaosRule, "id" | "fault">): ChaosRule => ({
  service: "x",
  probability: 1,
  enabled: true,
  ...partial,
});

describe("chaos rule probability", () => {
  it("never applies a domain fault from a zero-probability rule", () => {
    const chaos = new ChaosEngine();
    chaos.upsertRule(rule({ id: "lock-off", probability: 0, fault: { kind: "account_lock", accounts: [] } }));
    expect(chaos.domainFaultOf("x", "/2/tweets", 1_000, "account_lock")).toBeNull();
    chaos.upsertRule(rule({ id: "lock-nan", probability: Number.NaN, fault: { kind: "shadowban_wave", reachMultiplier: 0 } }));
    expect(chaos.domainFaultOf("x", "/2/tweets", 1_000, "shadowban_wave")).toBeNull();
  });
  it("still applies domain faults from positive-probability rules, skipping zero-probability ones", () => {
    const chaos = new ChaosEngine();
    chaos.upsertRule(rule({ id: "lock-off", probability: 0, fault: { kind: "account_lock", accounts: [] } }));
    chaos.upsertRule(rule({ id: "lock-on", probability: 1, fault: { kind: "account_lock", accounts: [] } }));
    expect(chaos.domainFaultOf("x", "/2/tweets", 1_000, "account_lock")?.rule.id).toBe("lock-on");
  });
  it("never tightens a rate limit from a zero-probability spike rule", () => {
    const chaos = new ChaosEngine();
    chaos.upsertRule(rule({ id: "spike-off", probability: 0, fault: { kind: "rate_limit_spike", multiplier: 50, retryAfterSec: 45 } }));
    const off = chaos.checkRateLimit("session-1", "x", "post", "/2/tweets", 1_000, { limit: 50, windowMs: 60_000 });
    expect(off.result.limit).toBe(50);
    expect(off.chaosRuleId).toBeUndefined();
    chaos.upsertRule(rule({ id: "spike-on", probability: 1, fault: { kind: "rate_limit_spike", multiplier: 50, retryAfterSec: 45 } }));
    const on = chaos.checkRateLimit("session-2", "x", "post", "/2/tweets", 1_000, { limit: 50, windowMs: 60_000 });
    expect(on.result.limit).toBe(1);
  });
});

