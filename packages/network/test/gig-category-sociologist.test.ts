import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a sociologist gig reads as writing_ops like a research assistant gig", () => {
  expect(parseGigPosting("post a gig: need a sociologist, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 sociologists, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two sociologists, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: 2 sociologists, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need a research assistant, $50/hr").category).toBe("writing_ops");
});

test("a sociologist request starts a gig like other counted roles", () => {
  expect(isGigCommand("need a sociologist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 sociologists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a sociologist?")).toBe(false);
  expect(isGigCommand("We don't need a sociologist in Brooklyn, $50/hr")).toBe(false);
});

test("a refused sociologist never supplies the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a sociologist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no sociologists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two sociologists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a copywriter, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor for sociologists").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need an anthropologist, $50/hr").category).toBeUndefined();
});
