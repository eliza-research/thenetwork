import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a vintner gig is recognised like other craft gig roles", () => {
  expect(isGigCommand("need a vintner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 vintners in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a vintner in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 vintners in Brooklyn, $50/hr")).toMatchObject({
    slots: 2,
    category: "creative",
  });
  expect(parseGigPosting("post a gig: need two vintners in Brooklyn, $50/hr").slots).toBe(2);
});

test("a vintner offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a vintner offering wine-making help")).toMatchObject({
    side: "offering",
    category: "creative",
  });
});

test("a vintner lookalike or a question is not a vintner gig", () => {
  expect(isGigCommand("need a vintnerx in Brooklyn, $50/hr")).toBe(false);
  expect(isGigCommand("Do you need a vintner?")).toBe(false);
  expect(parseGigPosting("post a gig: need a vintnerx in Brooklyn, $50/hr").category).toBeUndefined();
});
