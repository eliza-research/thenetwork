import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a psychologist gig reads as writing_ops like a research assistant gig", () => {
  expect(parseGigPosting("post a gig: need a psychologist, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 psychologists, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two psychologists, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: 2 psychologists, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need a research assistant, $50/hr").category).toBe("writing_ops");
});

test("a psychologist request starts a gig like other counted roles", () => {
  expect(isGigCommand("need a psychologist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 psychologists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a psychologist?")).toBe(false);
  expect(isGigCommand("We don't need a psychologist in Brooklyn, $50/hr")).toBe(false);
});

test("a refused psychologist never supplies the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a psychologist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no psychologists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two psychologists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a copywriter, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor for psychologists").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a psychologistx, $50/hr").category).toBeUndefined();
});
