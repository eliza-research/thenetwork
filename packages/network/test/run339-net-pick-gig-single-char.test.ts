import { describe, expect, test } from "vitest";
import { pickGigToClose } from "../src/gigs.ts";

describe("net-pick-gig-single-char", () => {
  test("net-pick-gig-single-char", () => {
    const open = [{ id: "g1", title: "mover gig" }] as never[];
    expect(pickGigToClose("x gig", open)).toBeUndefined();
    expect(pickGigToClose("the gig", open)).toBe(open[0]);
    expect(pickGigToClose("mover", open)).toBe(open[0]);
    expect(pickGigToClose("a gig", open)).toBe(open[0]); expect(pickGigToClose("an gig", open)).toBe(open[0]); expect(pickGigToClose("1 gig", open)).toBeUndefined();
    expect(pickGigToClose("\u00e9", open)).toBeUndefined(); expect(pickGigToClose("\u00df", open)).toBeUndefined();
  });
});
