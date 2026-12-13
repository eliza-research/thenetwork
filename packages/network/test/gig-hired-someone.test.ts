import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-hired-someone", () => {
  test("gig-hired-someone", () => {
    expect(gigFilledTarget("We hired someone")).toBe("");
    expect(gigFilledTarget("Hired someone for the gig")).toBe("gig");
  });
});
