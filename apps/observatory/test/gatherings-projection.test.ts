import { describe, expect, test } from "vitest";
import { gatheringFromService } from "../src/gatherings.ts";

const startsAt = Date.UTC(2026, 10, 15, 17, 0); // 2026-11-15 12:00 in New York
const row = () => ({
  app: "ntwrk", city: "nyc", id: "123e4567-e89b-12d3-a456-426614174000",
  month: "2026-11", venue: { id: "venue-1", kind: "curated", name: "Public Hall" },
  startsAt, endsAt: startsAt + 2 * 3_600_000, capacity: 40, revision: 1, status: "draft",
});

describe("gatheringFromService", () => {
  test("projects a gathering inside the draft bounds", () => {
    expect(gatheringFromService(row())?.capacity).toBe(40);
  });

  test("refuses a window, capacity or month the draft rule cannot produce", () => {
    const bad = [
      { ...row(), endsAt: startsAt }, // empty window
      { ...row(), endsAt: startsAt + 10 * 60_000 }, // under 30 minutes
      { ...row(), endsAt: startsAt + 7 * 3_600_000 }, // over six hours
      { ...row(), capacity: 2 },
      { ...row(), capacity: 151 },
      { ...row(), capacity: -5 },
      { ...row(), month: "2026-12" }, // window is in November in New York
      { ...row(), month: "2026-13" },
      { ...row(), revision: -1 },
      { ...row(), venue: { id: " ", kind: "curated", name: "Public Hall" } },
      { ...row(), venue: { id: "venue-1", kind: "curated", name: "  " } },
    ];
    for (const value of bad) expect(gatheringFromService(value)).toBeUndefined();
  });
});
