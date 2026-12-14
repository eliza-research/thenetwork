import { describe, expect, test } from "vitest";
import { gatheringFromService } from "../src/gatherings.ts";

const row = (over: Record<string, unknown> = {}) => ({
  app: "ntwrk", city: "nyc", id: "123e4567-e89b-12d3-a456-426614174000",
  month: "2026-12", venue: { id: "v1", kind: "curated", name: "Hall" },
  startsAt: 1_000, endsAt: 2_000, capacity: 10, revision: 0, status: "draft", ...over,
});

describe("gatheringFromService impossible values", () => {
  test("an impossible window, capacity, month or revision is refused", () => {
    for (const over of [
      { endsAt: 1_000 }, { endsAt: 500 }, { startsAt: -1_000 },
      { capacity: 0 }, { capacity: -3 },
      { month: "2026-13" }, { month: "Dec 2026" }, { revision: -1 },
    ]) {
      expect(gatheringFromService(row(over))).toBeUndefined();
    }
  });

  test("an ordinary gathering still reads through", () => {
    expect(gatheringFromService(row())).toMatchObject({
      month: "2026-12", startsAt: 1_000, endsAt: 2_000, capacity: 10, revision: 0, status: "draft",
    });
    expect(gatheringFromService(row({ status: "approved", revision: 2 }))?.status).toBe("approved");
  });
});
