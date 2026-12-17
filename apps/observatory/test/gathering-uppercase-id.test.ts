import { describe, expect, test } from "vitest";
import { gatheringFromService } from "../src/gatherings.ts";

const row = (id: string) => ({
  app: "ntwrk", city: "nyc", id, month: "2026-12",
  venue: { id: "v1", kind: "curated", name: "Hall" },
  startsAt: 1_000, endsAt: 2_000, capacity: 40, revision: 1, status: "draft",
});

describe("gatheringFromService id casing", () => {
  test("an uppercase UUID reads as the same gathering, id canonicalised lowercase", () => {
    expect(gatheringFromService(row("123E4567-E89B-12D3-A456-426614174000"))?.id)
      .toBe("123e4567-e89b-12d3-a456-426614174000");
    expect(gatheringFromService(row("123e4567-e89b-12d3-a456-426614174000"))?.id)
      .toBe("123e4567-e89b-12d3-a456-426614174000");
    expect(gatheringFromService(row("not-a-uuid"))).toBeUndefined();
  });
});
