import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-im-a-dog-groomer-offering-grooming", () => {
  test("gig-im-a-dog-groomer-offering-grooming", () => {
    expect(parseNaturalGigIntent("I'm a dog groomer offering grooming")?.side).toBe("offering");
    expect(parseNaturalGigIntent("I'm a cleaner offering cleaning services")?.side).toBe("offering");
  });
});
