import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-im-a-cobbler-offering-shoe-repairs", () => {
  test("gig-im-a-cobbler-offering-shoe-repairs", () => {
    expect(parseNaturalGigIntent("I'm a cobbler offering shoe repairs")?.side).toBe("offering");
    expect(parseNaturalGigIntent("I'm a cleaner offering cleaning services")?.side).toBe("offering");
  });
});
