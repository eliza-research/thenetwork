import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a whittler gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a whittler in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 whittlers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two whittlers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need whittling in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a whittler")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three whittlers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no whittlers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no whittling needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: without whittling").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no need for whittling").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no whittling, just tutoring").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a whittlerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need whittlingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need wood in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two whittlers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a whittler?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
