import { describe, expect, test } from "vitest";
import { gigSlotAnswer } from "../src/gigs.ts";

describe("net-gig-slot-couple-answer", () => {
  test("net-gig-slot-couple-answer", () => {
    expect(gigSlotAnswer("a couple")).toBe(2);
    expect(gigSlotAnswer("3")).toBe(3);
  });
});
