import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an arbitrator gig reads as writing_ops like a translator or bookkeeper gig", () => {
  expect(parseGigPosting("post a gig: need an arbitrator in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 arbitrators in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two arbitrators in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need a translator in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a bookkeeper in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an arbitrator")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three arbitrators").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no arbitrators needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an arbitratorx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two arbitrators in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an arbitrator?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
