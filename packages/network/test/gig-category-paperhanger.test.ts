import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a paperhanger gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a paperhanger in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a paper hanger in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a paper-hanger in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a wallpaper hanger in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a wallpaper-hanger in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 paperhangers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two wallpaper hangers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need paperhanging in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need paper hanging in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need wallpaper-hanging in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need wallpapering in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a paperhanger")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three paperhangers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no paperhangers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no paperhanging needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no wallpapering needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not paperhanging")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a paperhangerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need paperhangingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need wallpaper in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a paperhanger in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a wallpaper hanger in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two paper hangers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a paperhanger?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
