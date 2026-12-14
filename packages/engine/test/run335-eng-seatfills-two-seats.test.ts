import { describe, expect, test } from "vitest";
import { seatFills } from "../src/packs/business/seats.ts";

describe("eng-seatfills-two-seats", () => {
  test("eng-seatfills-two-seats", () => {
    const fills = seatFills({ interactions: [], openOpportunities: [{ participants: ["job:p1", "job:p2", "m1"] }] } as never);
    expect([...(fills.get("job:p1") ?? [])]).toEqual(["m1"]); expect([...(fills.get("job:p2") ?? [])]).toEqual(["m1"]);
  });
});
