import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an endongoist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need an endongoist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 endongoists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two endongoists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted endongoists start a gig, refused endongoists do not supply category or count", () => {
  expect(isGigCommand("need 2 endongoists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not an endongoist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no endongoists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two endongoists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("Do you need two endongoists?")).toBe(false);
});

test("an endongoist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three endongoists").slots).toBeUndefined();
  expect(parseGigPosting("need an endongoist to serve 12 people").slots).toBeUndefined();
});
