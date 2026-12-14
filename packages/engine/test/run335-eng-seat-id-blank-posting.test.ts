import { describe, expect, test } from "vitest";
import { isGigSeatId, isSeatId } from "../src/packs/business/seats.ts";

describe("eng-seat-id-blank-posting", () => {
  test("eng-seat-id-blank-posting", () => {
    expect(isSeatId("job:")).toBe(false); expect(isSeatId("job:  ")).toBe(false); expect(isSeatId("job:p1")).toBe(true);
    expect(isGigSeatId("gig:")).toBe(false); expect(isGigSeatId("gig:g1")).toBe(true);
  });
});
