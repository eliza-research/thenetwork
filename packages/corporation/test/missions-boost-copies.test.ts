import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { Rng } from "../../core/src/rng.ts";
import { MissionsEngine } from "../src/missions.ts";

describe("missions boost copies", () => {
  test("mutating handed-out boosts does not rewrite spend history", () => {
    const engine = new MissionsEngine({
      clock: new SimClock(Date.UTC(2026, 11, 13, 5, 0, 0)),
      rng: new Rng("missions-boost-copy"),
    });
    const res = engine.recordMicroBoost({ campaignId: "camp_copy", armId: "arm_copy", amountCents: 100 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    res.boost.amountCents = 999_999;
    const stats = engine.getBoostStats();
    (stats.boosts as { amountCents: number }[])[0]!.amountCents = 1;
    (stats.boosts as { amountCents: number }[]).push({ amountCents: 5000 });

    const after = engine.getBoostStats();
    expect(after.boosts).toHaveLength(1);
    expect(after.boosts[0]!.amountCents).toBe(100);
    expect(after.totalBoostSpentCents).toBe(100);
  });
});
