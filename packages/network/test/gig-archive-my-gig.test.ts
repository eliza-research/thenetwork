import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand } from "../src/gigs.ts";

describe("gig-archive-my-gig", () => {
  test("gig-archive-my-gig", () => {
    expect(gigCloseTarget("Archive my gig")).toBe("");
    expect(gigCloseTarget("Close my gig")).toBe("");
  });
});
