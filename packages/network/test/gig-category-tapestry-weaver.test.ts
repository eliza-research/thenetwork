import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a tapestry weaver gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a tapestry weaver in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tapestry-weaver in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 tapestry weavers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two tapestry weavers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need tapestry weaving in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need tapestry-weaving in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a tapestry weaver")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three tapestry weavers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no tapestry weavers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no tapestry weaving needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not tapestry weaving")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tapestry weaverx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need tapestry weavingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tapestry in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a weaver in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a tapestry weaver in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a tapestry-weaver in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two tapestry weavers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a tapestry weaver?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
