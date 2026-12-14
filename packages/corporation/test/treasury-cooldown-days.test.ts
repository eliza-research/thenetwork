import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { TreasuryEngine } from "../src/treasury.ts";

const START_MS = Date.UTC(2026, 10, 2, 14, 0, 0);

describe("completeCooldown elapsed-days bounds", () => {
  it("Infinity/NaN explicit days do not clear the 30-day cooldown", () => {
    const engine = new TreasuryEngine({ clock: new SimClock(START_MS) });
    expect(engine.startOffering("OfferingRegD506b").ok).toBe(true);
    expect(engine.closeOffering().ok).toBe(true);
    for (const days of [Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      const res = engine.completeCooldown(days);
      expect(res.ok).toBe(false);
      expect(engine.getState().cooldownClear).toBe(false);
    }
    expect(engine.completeCooldown(29).ok).toBe(false);
    expect(engine.completeCooldown(30).ok).toBe(true);
    expect(engine.getState().cooldownClear).toBe(true);
  });
});
