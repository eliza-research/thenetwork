import { describe, expect, it } from "vitest";
import { ChaosEngine, type ChaosRule } from "../src/chaos.ts";

const spike = (id: string, multiplier: number, retryAfterSec: number): ChaosRule => ({
  id,
  service: "x",
  probability: 1,
  enabled: true,
  fault: { kind: "rate_limit_spike", multiplier, retryAfterSec },
});

describe("chaos rate-limit spikes", () => {
  it("the strongest spike wins, whichever order the rules were added in", () => {
    for (const rules of [
      [spike("strong", 10, 60), spike("weak", 2, 30)],
      [spike("weak", 2, 30), spike("strong", 10, 60)],
    ]) {
      const chaos = new ChaosEngine();
      for (const rule of rules) chaos.upsertRule(rule);
      const first = chaos.checkRateLimit("session-1", "x", "post", "/2/tweets", 1_000, { limit: 50, windowMs: 60_000 });
      expect(first.result.limit).toBe(5);
      let blocked = first;
      for (let i = 0; i < 5; i++) {
        blocked = chaos.checkRateLimit("session-1", "x", "post", "/2/tweets", 1_000, { limit: 50, windowMs: 60_000 });
      }
      expect(blocked.result.allowed).toBe(false);
      expect(blocked.result.retryAfterSec).toBe(60);
      expect(blocked.chaosRuleId).toBe("strong");
    }
  });
});
