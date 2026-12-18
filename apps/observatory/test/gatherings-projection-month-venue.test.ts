import { describe, expect, test } from "vitest";
import { gatheringFromService } from "../src/gatherings.ts";

const row = {
  app: "ntwrk", city: "nyc", id: "123e4567-e89b-42d3-a456-426614174000",
  month: "2026-10", venue: { kind: "curated", id: "prospect-long-meadow", name: "Long Meadow" },
  startsAt: 1_760_000_000_000, endsAt: 1_760_007_200_000, capacity: 24, revision: 1, status: "draft",
};

describe("gatheringFromService month and venue", () => {
  test("a well-formed row still projects", () => {
    expect(gatheringFromService(row)?.month).toBe("2026-10");
  });

  test("a month that is not YYYY-MM does not project", () => {
    for (const month of ["2026-13", "2026-00", "Oct 2026", "2026-1", ""]) {
      expect(gatheringFromService({ ...row, month })).toBeUndefined();
    }
  });

  test("a blank venue id or name does not project", () => {
    expect(gatheringFromService({ ...row, venue: { ...row.venue, id: "  " } })).toBeUndefined();
    expect(gatheringFromService({ ...row, venue: { ...row.venue, name: "" } })).toBeUndefined();
  });
});
