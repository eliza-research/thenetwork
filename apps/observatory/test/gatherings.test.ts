import { describe, expect, test } from "vitest";
import { gatheringFromService } from "../src/gatherings.ts";

const startsAt = Date.UTC(2026, 9, 10, 16);
const valid = {
  app: "ntwrk",
  city: "nyc",
  id: "123e4567-e89b-12d3-a456-426614174000",
  month: "2026-10",
  venue: { kind: "curated", id: "prospect-long-meadow", name: "Prospect Park Long Meadow" },
  startsAt,
  endsAt: startsAt + 2 * 60 * 60_000,
  capacity: 24,
  revision: 0,
  status: "draft",
};

describe("gatheringFromService", () => {
  test("accepts a gathering the service contract can store", () => {
    expect(gatheringFromService(valid)).toMatchObject({ month: "2026-10", capacity: 24, revision: 0, status: "draft" });
    expect(gatheringFromService({ ...valid, status: "approved", revision: 1 })).toMatchObject({ revision: 1, status: "approved" });
  });

  test("refuses rows outside the monthly-gathering contract instead of showing them as reviewable", () => {
    const rows = [
      { ...valid, month: "2026-13" },
      { ...valid, month: "2026-11" },
      { ...valid, venue: { ...valid.venue, id: "bad venue" } },
      { ...valid, venue: { ...valid.venue, name: "   " } },
      { ...valid, startsAt: -1 },
      { ...valid, endsAt: startsAt + 29 * 60_000 },
      { ...valid, endsAt: startsAt + 6 * 60 * 60_000 + 1 },
      { ...valid, capacity: 2 },
      { ...valid, capacity: 151 },
      { ...valid, revision: -1 },
      { ...valid, revision: 1 },
      { ...valid, status: "approved", revision: 0 },
    ];
    for (const row of rows) expect(gatheringFromService(row)).toBeUndefined();
  });
});
