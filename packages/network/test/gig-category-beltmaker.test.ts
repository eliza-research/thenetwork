import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a beltmaker gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a beltmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need beltmakers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a belt maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a belt-maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 belt makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two belt makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need beltmaking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need belt making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need belt-making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a belt maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three belt makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no belt makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no beltmaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no belt making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not belt making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not belt-making").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a beltmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need belt makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a belt in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a belt maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a beltmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two belt makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a belt maker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
