import { describe, expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.js";

describe("fencer gigs", () => {
  test("a fencer gig reads as labor_moving", () => {
    expect(parseGigPosting("post a gig: need a fencer in Brooklyn, $50/hr").category).toBe("labor_moving");
  });

  test("counted fencer gigs read as labor_moving", () => {
    expect(parseGigPosting("post a gig: need 2 fencers, $50/hr").category).toBe("labor_moving");
  });

  test("fencing gigs read as labor_moving", () => {
    expect(parseGigPosting("post a gig: need fencing for a backyard, $50/hr").category).toBe("labor_moving");
  });
});
