import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a watchmaker gig reads like a carpenter gig", () => {
  expect(isGigCommand("need a watchmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 watchmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two watchmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two watchmakers?")).toBe(false);
  expect(parseGigPosting("post a gig: need a watchmaker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need watch repair in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 watchmakers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two watchmakers in Brooklyn, $50/hr").slots).toBe(2);
});

test("a watchmaker offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a watchmaker offering watch repair")).toMatchObject({
    side: "offering",
    category: "labor_moving",
  });
});
