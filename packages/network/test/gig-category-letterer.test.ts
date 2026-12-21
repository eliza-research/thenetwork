import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a letterer gig reads as creative like an illustrator gig", () => {
  expect(parseGigPosting("post a gig: need a letterer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 letterers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two letterers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need lettering in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a sign lettered in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a hand-lettered chalkboard in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an illustrator in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a letterer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three letterers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no letterers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no lettering needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no sign lettered").category).toBeUndefined();
  expect(parseGigPosting("post a gig: lettering not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, no lettering needed")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a lettererx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need letteringx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need letters in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two letterers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a letterer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
