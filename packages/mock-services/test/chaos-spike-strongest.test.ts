import { describe, expect, it } from "vitest";
import { ChaosEngine } from "../src/chaos.ts";
const rule = (id: string, multiplier: number) => ({
  id, service: "*", probability: 1, enabled: true,
  fault: { kind: "rate_limit_spike", multiplier, retryAfterSec: 30 },
}) as never;
describe("chaos rate-limit spikes", () => {
  it("applies the strongest spike and ignores a non-finite multiplier", () => {
    const engine = new ChaosEngine();
    engine.upsertRule(rule("strong", 10));
    engine.upsertRule(rule("weak", 2));
    const first = engine.checkRateLimit("s1", "twilio" as never, "b", "/x", 1000, { limit: 100, windowMs: 60_000 });
    expect(first.result.limit).toBe(10);
    const engine2 = new ChaosEngine();
    engine2.upsertRule(rule("nan", Number.NaN));
    const second = engine2.checkRateLimit("s1", "twilio" as never, "b", "/x", 1000, { limit: 100, windowMs: 60_000 });
    expect(second.result.limit).toBe(100);
  });
});
