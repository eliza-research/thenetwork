import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a clothmaker gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a clothmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need clothmakers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a cloth maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a cloth-maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 cloth makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two cloth makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need clothmaking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need cloth making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need cloth-making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a cloth maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three cloth makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no cloth makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no clothmaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no cloth making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not cloth making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not cloth-making").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a clothmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need cloth makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a cloth in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a cloth maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a clothmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two cloth makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a cloth maker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
