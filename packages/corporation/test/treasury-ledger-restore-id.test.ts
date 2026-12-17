import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { AutonomousCorporation, createMemoryCorpRepository } from "../src/index.ts";

const START_MS = Date.UTC(2026, 11, 6, 16, 0, 0);

describe("treasury ledger ids after restore", () => {
  it("a new corporation on a restored repository still writes the next day's ledger rows", async () => {
    const repo1 = createMemoryCorpRepository();
    const corp1 = new AutonomousCorporation({ clock: new SimClock(START_MS), seed: "restore-id", repository: repo1 });
    await corp1.runAutonomousDay({
      dayId: "day_1", city: "nyc", activeMau: 100, baseRevenueCents: 10_000, infraCostCents: 4_000,
    });
    const before = await repo1.listTreasuryLedger();
    expect(before.map((r) => r.idempotencyKey).sort()).toEqual(["day_1_cost", "day_1_rev"]);

    // Restart: restore the snapshot into a fresh repository and build a new
    // corporation (its in-memory id sequence starts again from zero).
    const repo2 = createMemoryCorpRepository();
    await repo2.restore(await repo1.snapshot());
    const corp2 = new AutonomousCorporation({ clock: new SimClock(START_MS + 86_400_000), seed: "restore-id", repository: repo2 });
    await corp2.runAutonomousDay({
      dayId: "day_2", city: "nyc", activeMau: 100, baseRevenueCents: 5_000, infraCostCents: 2_000,
    });

    const rows = await repo2.listTreasuryLedger();
    expect(rows.map((r) => r.idempotencyKey).sort()).toEqual([
      "day_1_cost", "day_1_rev", "day_2_cost", "day_2_rev",
    ]);
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
  });
});
