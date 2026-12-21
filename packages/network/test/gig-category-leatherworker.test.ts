import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a leatherworker gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a leatherworker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 leatherworkers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two leatherworkers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need leatherwork help in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need leatherworking help in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a leatherworker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three leatherworkers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no leatherworkers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a leatherworkerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two leatherworkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a leatherworker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
