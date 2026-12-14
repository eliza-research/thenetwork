import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-i-need-a-driver", () => {
  test("gig-i-need-a-driver", () => {
    expect(isGigCommand("I need a driver")).toBe(true);
    expect(isGigCommand("I need an assistant")).toBe(true);
  });
});
