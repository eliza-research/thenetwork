import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-im-a-personal-trainer-offering-sessions", () => {
  test("gig-im-a-personal-trainer-offering-sessions", () => {
    expect(parseNaturalGigIntent("I'm a personal trainer offering sessions")?.side).toBe("offering");
    expect(parseNaturalGigIntent("I'm a cleaner offering cleaning services")?.side).toBe("offering");
  });
});
