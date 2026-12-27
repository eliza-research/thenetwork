import { describe, expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.js";

describe("home stager gigs", () => {
  test("a home stager gig reads as creative", () => {
    expect(parseGigPosting("post a gig: need a home stager in Brooklyn, $50/hr").category).toBe("creative");
  });

  test("counted home stager gigs read as creative", () => {
    expect(parseGigPosting("post a gig: need 2 home stagers, $50/hr").category).toBe("creative");
  });

  test("home staging gigs read as creative", () => {
    expect(parseGigPosting("post a gig: need home staging for a listing, $50/hr").category).toBe("creative");
  });
});
