import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a girdlemaker gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a girdlemaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need girdlemakers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a girdle maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a girdle-maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 girdle makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two girdle makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need girdlemaking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need girdle making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need girdle-making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a girdle maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three girdle makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need a girdlemaking tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a girdle-making instructor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: no girdle makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no girdlemaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no girdle making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: girdlemaking is not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a girdle maker is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not girdle making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not girdle-making").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a girdlemakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need girdle makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a girdle in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a girdle maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a girdlemaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two girdle makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a girdle maker?")).toBe(false);
});

test("girdlemakers named as the audience do not set the category", () => {
  expect(parseGigPosting("post a gig: need someone to carry cases for two girdlemakers in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need someone to carry cases for girdlemakers in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: looking for girdlemakers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a girdlemaker for a party in Brooklyn, $50/hr").category).toBe("creative");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
