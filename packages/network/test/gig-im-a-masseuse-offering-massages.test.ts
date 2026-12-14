import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-im-a-masseuse-offering-massages", () => {
  test("gig-im-a-masseuse-offering-massages", () => {
    expect(parseNaturalGigIntent("I'm a masseuse offering massages")?.side).toBe("offering");
    expect(parseNaturalGigIntent("I'm a cleaner offering cleaning services")?.side).toBe("offering");
  });
});
