import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-im-a-plasterer-offering-plastering", () => {
  test("gig-im-a-plasterer-offering-plastering", () => {
    expect(parseNaturalGigIntent("I'm a plasterer offering plastering")?.side).toBe("offering");
    expect(parseNaturalGigIntent("I'm a cleaner offering cleaning services")?.side).toBe("offering");
  });
});
