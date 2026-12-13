import { describe, expect, test } from "vitest";
import { parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig seeking second job", () => {
  test("second-job and part-time phrasing is gig seeking", () => {
    expect(parseNaturalGigIntent("looking for a second job")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("looking for part-time work")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("looking for weekend work")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("looking for a gig")?.side).toBe("seeking");
  });
});
