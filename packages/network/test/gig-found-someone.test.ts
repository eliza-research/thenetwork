import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand } from "../src/gigs.ts";

describe("gig-found-someone", () => {
  test("gig-found-someone", () => {
    expect(gigFilledTarget("Found someone for the gig")).toBe("gig");
    expect(gigFilledTarget("Hired someone for the gig")).toBe("gig");
  });
});
