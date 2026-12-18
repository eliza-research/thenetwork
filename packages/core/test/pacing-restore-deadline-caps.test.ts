import { describe, expect, it } from "vitest";
import { SimClock } from "../src/clock.ts";
import { AimdController, MultiSignalCircuitBreaker } from "../src/pacing/index.ts";

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const DAY = 86_400_000;

describe("pacing restore deadline caps", () => {
  it("caps a restored AIMD nextAllowedAtMs at now + MAX_RETRY_AFTER_MS", () => {
    const clock = new SimClock(NOW);
    const base = new AimdController({ clock, config: { maxConcurrency: 4 } }).snapshot();
    const restored = new AimdController({
      clock,
      config: { maxConcurrency: 4 },
      initial: { ...base, nextAllowedAtMs: NOW + DAY },
    });
    expect(restored.snapshot().nextAllowedAtMs).toBe(NOW + 900_000);
  });

  it("keeps a restored AIMD deadline inside the cap", () => {
    const clock = new SimClock(NOW);
    const base = new AimdController({ clock, config: { maxConcurrency: 4 } }).snapshot();
    const restored = new AimdController({
      clock,
      config: { maxConcurrency: 4 },
      initial: { ...base, nextAllowedAtMs: NOW + 60_000 },
    });
    expect(restored.snapshot().nextAllowedAtMs).toBe(NOW + 60_000);
  });

  it("caps a restored breaker cooldownUntilMs at now + maxCooldownMs", () => {
    const clock = new SimClock(NOW);
    const base = new MultiSignalCircuitBreaker({ clock, scopeKey: "test" }).snapshot();
    const restored = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "test",
      initial: { ...base, state: "open", cooldownUntilMs: NOW + DAY },
    });
    expect(restored.snapshot().cooldownUntilMs).toBe(NOW + 900_000);
  });

  it("drops a restored probe lease granted in the future", () => {
    const clock = new SimClock(NOW);
    const base = new MultiSignalCircuitBreaker({ clock, scopeKey: "test" }).snapshot();
    const restored = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "test",
      initial: {
        ...base,
        state: "half_open",
        halfOpenProbeInFlight: true,
        halfOpenProbeGrantedAtMs: NOW + DAY,
      },
    });
    expect(restored.snapshot().halfOpenProbeInFlight).toBe(false);
    expect(restored.snapshot().halfOpenProbeGrantedAtMs).toBeNull();
  });

  it("keeps a restored probe lease granted in the past", () => {
    const clock = new SimClock(NOW);
    const base = new MultiSignalCircuitBreaker({ clock, scopeKey: "test" }).snapshot();
    const restored = new MultiSignalCircuitBreaker({
      clock,
      scopeKey: "test",
      initial: {
        ...base,
        state: "half_open",
        halfOpenProbeInFlight: true,
        halfOpenProbeGrantedAtMs: NOW - 1_000,
      },
    });
    expect(restored.snapshot().halfOpenProbeInFlight).toBe(true);
    expect(restored.snapshot().halfOpenProbeGrantedAtMs).toBe(NOW - 1_000);
  });
});
