import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-im-a-window-cleaner-offering-cleaning", () => {
  test("gig-im-a-window-cleaner-offering-cleaning", () => {
    expect(parseNaturalGigIntent("I'm a window cleaner offering cleaning")?.side).toBe("offering");
    expect(parseNaturalGigIntent("I'm a cleaner offering cleaning services")?.side).toBe("offering");
  });
});
