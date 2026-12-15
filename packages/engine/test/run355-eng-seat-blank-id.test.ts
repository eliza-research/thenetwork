import { describe, expect, test } from "vitest";
import { isGigSeatId, isSeatId } from "../src/packs/business/seats.ts";

describe("eng-seat-blank-id", () => {
  test("eng-seat-blank-id", () => {
    expect(isSeatId("job:" as never)).toBe(false);
    expect(isSeatId("job:  " as never)).toBe(false);
    expect(isSeatId("job:p1" as never)).toBe(true);
    expect(isGigSeatId("gig:" as never)).toBe(false);
    expect(isGigSeatId("gig:g1" as never)).toBe(true);
  });
});
