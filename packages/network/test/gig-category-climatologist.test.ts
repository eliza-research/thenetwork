import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a climatologist gig reads as writing_ops like a research assistant gig", () => {
  expect(parseGigPosting("post a gig: need a climatologist, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 climatologists, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two climatologists, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: 2 climatologists, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need a research assistant, $50/hr").category).toBe("writing_ops");
});

test("a climatologist request starts a gig like other counted roles", () => {
  expect(isGigCommand("need a climatologist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 climatologists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a climatologist?")).toBe(false);
  expect(isGigCommand("We don't need a climatologist in Brooklyn, $50/hr")).toBe(false);
});

test("a refused climatologist never supplies the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a climatologist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no climatologists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two climatologists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a copywriter, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor for climatologists").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a geologist, $50/hr").category).toBeUndefined();
});
