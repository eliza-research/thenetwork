import { describe, expect, it } from "vitest";
import { DAY, SimClock } from "../../core/src/clock.ts";
import { TreasuryEngine } from "../src/treasury.ts";

const START_MS = Date.UTC(2026, 10, 2, 14, 0, 0);

describe("completeCooldown elapsed-days bounds", () => {
  it("only 30 full days on the clock clear the offering cooldown", () => {
    const clock = new SimClock(START_MS);
    const engine = new TreasuryEngine({ clock });
    expect(engine.startOffering("OfferingRegD506b").ok).toBe(true);
    expect(engine.closeOffering().ok).toBe(true);
    for (const days of [Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, 30]) {
      const res = Reflect.apply(engine.completeCooldown, engine, [days]);
      expect(res.ok).toBe(false);
      expect(engine.getState().cooldownClear).toBe(false);
    }
    clock.advance(30 * DAY - 1);
    expect(engine.completeCooldown().ok).toBe(false);
    clock.advance(1);
    expect(engine.completeCooldown()).toMatchObject({ ok: true, elapsedDays: 30 });
    expect(engine.getState().cooldownClear).toBe(true);
  });
});
