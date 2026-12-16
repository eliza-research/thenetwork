import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an anthropologist gig reads as writing_ops like a research assistant gig", () => {
  expect(parseGigPosting("post a gig: need an anthropologist, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 anthropologists, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two anthropologists, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: 2 anthropologists, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need a research assistant, $50/hr").category).toBe("writing_ops");
});

test("an anthropologist request starts a gig like other counted roles", () => {
  expect(isGigCommand("need an anthropologist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 anthropologists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an anthropologist?")).toBe(false);
  expect(isGigCommand("We don't need an anthropologist in Brooklyn, $50/hr")).toBe(false);
});

test("a refused anthropologist never supplies the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an anthropologist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no anthropologists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two anthropologists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a copywriter, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor for anthropologists").category).toBe("tutoring");
});
