import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a mittenmaker gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a mittenmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 mittenmakers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two mittenmakers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a mitten-maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mitten maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need mittenmaking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need mitten-making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need mitten making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need mitten_making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need mitten work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need mitten-working in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need mittenmaker work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a mittenmaker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three mittenmakers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no mittenmakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no mittenmaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no mitten-making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not mitten work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not mitten-working").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not mitten_making").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not mittenmaker work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a mittenmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mitten in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a mittenmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a mitten-maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two mittenmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a mittenmaker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a seamstress in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
