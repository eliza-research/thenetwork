import { describe, expect, test } from "vitest";
import { gatheringFromService } from "../src/gatherings.ts";

const start = Date.UTC(2027, 0, 15, 0, 0, 0);
const valid = {
  app: "ntwrk",
  city: "nyc",
  id: "123e4567-e89b-12d3-a456-426614174000",
  month: "2027-01",
  venue: { kind: "curated", id: "venue-1", name: "Venue One" },
  startsAt: start,
  endsAt: start + 2 * 3_600_000,
  capacity: 20,
  revision: 0,
  status: "draft",
};

describe("gatheringFromService validation", () => {
  test("accepts a row the monthly_gatherings table could hold", () => {
    expect(gatheringFromService(valid)?.id).toBe(valid.id);
    expect(gatheringFromService({ ...valid, status: "approved", revision: 1 })?.status).toBe("approved");
  });

  test("refuses rows the table checks would reject", () => {
    expect(gatheringFromService({ ...valid, month: "banana" })).toBeUndefined();
    expect(gatheringFromService({ ...valid, month: "2027-13" })).toBeUndefined();
    expect(gatheringFromService({ ...valid, capacity: -5 })).toBeUndefined();
    expect(gatheringFromService({ ...valid, capacity: 2 })).toBeUndefined();
    expect(gatheringFromService({ ...valid, capacity: 151 })).toBeUndefined();
    expect(gatheringFromService({ ...valid, endsAt: start - 1 })).toBeUndefined();
    expect(gatheringFromService({ ...valid, endsAt: start + 10 * 60_000 })).toBeUndefined();
    expect(gatheringFromService({ ...valid, endsAt: start + 7 * 3_600_000 })).toBeUndefined();
    expect(gatheringFromService({ ...valid, venue: { ...valid.venue, name: "" } })).toBeUndefined();
    expect(gatheringFromService({ ...valid, venue: { ...valid.venue, id: "" } })).toBeUndefined();
    expect(gatheringFromService({ ...valid, revision: 99 })).toBeUndefined();
    expect(gatheringFromService({ ...valid, status: "approved", revision: 0 })).toBeUndefined();
  });
});
