import { describe, expect, test } from "vitest";
import { gigSlotAnswer } from "../src/gigs.ts";

describe("gig-slot-answer-zero", () => {
  test("gig-slot-answer-zero", () => {
    expect(gigSlotAnswer("0")).toBeUndefined();
    expect(gigSlotAnswer("3")).toBe(3);
    expect(gigSlotAnswer("two")).toBe(2);
  });
});
