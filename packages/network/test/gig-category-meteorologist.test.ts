import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a meteorologist gig reads as writing_ops like a research assistant gig", () => {
  expect(parseGigPosting("post a gig: need a meteorologist, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 meteorologists, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two meteorologists, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: 2 meteorologists, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need a research assistant, $50/hr").category).toBe("writing_ops");
});

test("a meteorologist request starts a gig like other counted roles", () => {
  expect(isGigCommand("need a meteorologist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 meteorologists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a meteorologist?")).toBe(false);
  expect(isGigCommand("We don't need a meteorologist in Brooklyn, $50/hr")).toBe(false);
});

test("a refused meteorologist never supplies the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a meteorologist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no meteorologists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two meteorologists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a copywriter, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor for meteorologists").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a geologist, $50/hr").category).toBeUndefined();
});
