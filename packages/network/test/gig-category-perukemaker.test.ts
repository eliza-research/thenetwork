import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a perukemaker gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a perukemaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need perukemakers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a peruke maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a peruke-maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 peruke makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two peruke makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need perukemaking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need peruke making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need peruke-making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a peruke maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three peruke makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no peruke makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no perukemaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no peruke making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not peruke making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not peruke-making").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a perukemakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need peruke makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a peruke in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a peruke maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a perukemaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two peruke makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a peruke maker?")).toBe(false);
});

test("bare-plural perukemaker requests start a gig", () => {
  expect(isGigCommand("need perukemakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for perukemakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring perukemakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need peruke makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for peruke makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring peruke makers in Brooklyn, $50/hr")).toBe(true);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
