import { describe, expect, test } from "vitest";
import { parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig offering alterations", () => {
  test("offering or available for alterations reads as a gig offering", () => {
    expect(parseNaturalGigIntent("I'm offering alterations")?.side).toBe("offering");
    expect(parseNaturalGigIntent("Offering clothing alterations in Brooklyn")?.side).toBe("offering");
    expect(parseNaturalGigIntent("Available for alterations this weekend")?.side).toBe("offering");
  });

  test("existing offering phrasing is unchanged", () => {
    expect(parseNaturalGigIntent("I'm offering tutoring")?.side).toBe("offering");
    expect(parseNaturalGigIntent("I'm a tailor offering alterations")?.side).toBe("offering");
  });
});
