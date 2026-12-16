import { describe, expect, test } from "vitest";
import { gatheringFromService } from "../src/gatherings.ts";

const row = (extra: Record<string, unknown> = {}) => ({
  app: "ntwrk", city: "nyc", id: "123e4567-e89b-12d3-a456-426614174000", month: "2026-12",
  venue: { id: "v1", kind: "curated", name: "Hall" },
  startsAt: 1_000, endsAt: 2_000, capacity: 40, revision: 1, status: "draft", ...extra,
});

describe("gatheringFromService window and capacity", () => {
  test("a well-formed row still reads as a gathering view", () => {
    expect(gatheringFromService(row())?.capacity).toBe(40);
  });
  test("an impossible window, capacity, revision or month is not a gathering view", () => {
    expect(gatheringFromService(row({ endsAt: 1_000 }))).toBeUndefined();
    expect(gatheringFromService(row({ endsAt: 500 }))).toBeUndefined();
    expect(gatheringFromService(row({ capacity: -5 }))).toBeUndefined();
    expect(gatheringFromService(row({ revision: -1 }))).toBeUndefined();
    expect(gatheringFromService(row({ month: "2026-13" }))).toBeUndefined();
    expect(gatheringFromService(row({ venue: { id: " ", kind: "curated", name: "Hall" } }))).toBeUndefined();
  });
});
