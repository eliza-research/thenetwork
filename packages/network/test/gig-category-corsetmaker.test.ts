import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a corsetmaker gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a corsetmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a corset-maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a corset maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 corsetmakers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two corsetmakers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need corsetry in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need corsetry work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need corsetry-work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need corsetry working in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need corsetrywork in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need corsetry_work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need corset making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need corset-making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need corsetmaking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need corset_making work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need corsetmaker work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a corsetmaker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three corsetmakers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no corsetmakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no corsetry needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no corsetry work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not corsetry work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not corsetry-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not corset-making").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not corsetmaking").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a corsetmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need corsetryx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a corset in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a corsetmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two corsetmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a corsetmaker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
