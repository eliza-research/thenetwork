import { describe, expect, test } from "vitest";
import { gigSlotAnswer } from "../src/gigs.ts";

describe("net-gig-slot-answer-unsafe-count", () => {
  test("net-gig-slot-answer-unsafe-count", () => {
    expect(gigSlotAnswer("999999999999999999")).toBeUndefined(); expect(gigSlotAnswer("100000")).toBeUndefined();
    expect(gigSlotAnswer("3")).toBe(3);
  });
});
