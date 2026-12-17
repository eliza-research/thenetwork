import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bandurriaist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a bandurriaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 bandurriaists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("bandurriaist counts reach slots and start a gig, questions do not", () => {
  expect(parseGigPosting("post a gig: need two bandurriaists in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("need a bandurriaist in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 bandurriaists in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need two bandurriaists?")).toBe(false);
});

test("a refused bandurriaist does not set the category", () => {
  expect(parseGigPosting("post a gig: need a cleaner, not a bandurriaist, $50/hr in Brooklyn").category).toBeUndefined();
});
