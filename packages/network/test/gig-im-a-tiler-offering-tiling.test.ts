import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-im-a-tiler-offering-tiling", () => {
  test("gig-im-a-tiler-offering-tiling", () => {
    expect(parseNaturalGigIntent("I'm a tiler offering tiling")?.side).toBe("offering");
    expect(parseNaturalGigIntent("I'm a cleaner offering cleaning services")?.side).toBe("offering");
  });
});
