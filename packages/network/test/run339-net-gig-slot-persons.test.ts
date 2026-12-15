import { describe, expect, test } from "vitest";
import { gigSlotAnswer } from "../src/gigs.ts";

describe("net-gig-slot-persons", () => {
  test("net-gig-slot-persons", () => {
    expect(gigSlotAnswer("two persons")).toBe(2);
    expect(gigSlotAnswer("3 persons")).toBe(3);
    expect(gigSlotAnswer("two people")).toBe(2);
    expect(gigSlotAnswer("persons")).toBeUndefined();
    expect(gigSlotAnswer("two individuals")).toBe(2); expect(gigSlotAnswer("individuals")).toBeUndefined();
  });
});
