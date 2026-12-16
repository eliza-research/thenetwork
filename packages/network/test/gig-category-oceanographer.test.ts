import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an oceanographer gig reads as writing_ops like a research assistant gig", () => {
  expect(parseGigPosting("post a gig: need an oceanographer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need oceanography help, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a research assistant, $50/hr").category).toBe("writing_ops");
});

test("a stated oceanographer count supplies the slots and starts a gig", () => {
  expect(parseGigPosting("post a gig: need 2 oceanographers, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two oceanographers, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need an oceanographer for 2 slots").slots).toBe(2);
  expect(isGigCommand("need an oceanographer")).toBe(true);
  expect(isGigCommand("need 2 oceanographers")).toBe(true);
  expect(isGigCommand("Do you need two oceanographers?")).toBe(false);
  expect(isGigCommand("Need an oceanographer?")).toBe(false);
});

test("a refused oceanographer never supplies the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an oceanographer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two oceanographers, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no oceanographers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for oceanographers").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a bookseller, $50/hr").category).toBeUndefined();
});
