import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a hydrologist gig reads as writing_ops like a research assistant gig", () => {
  expect(parseGigPosting("post a gig: need a hydrologist, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 hydrologists, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two hydrologists, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: 2 hydrologists, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need a research assistant, $50/hr").category).toBe("writing_ops");
});

test("a hydrologist request starts a gig like other counted roles", () => {
  expect(isGigCommand("need a hydrologist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 hydrologists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a hydrologist?")).toBe(false);
  expect(isGigCommand("We don't need a hydrologist in Brooklyn, $50/hr")).toBe(false);
});

test("a refused hydrologist never supplies the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a hydrologist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no hydrologists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two hydrologists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a copywriter, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor for hydrologists").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a hydrologistx, $50/hr").category).toBeUndefined();
});
