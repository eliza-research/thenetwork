import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a linguist gig reads as writing_ops like a proofreader or editor gig", () => {
  expect(parseGigPosting("post a gig: need a linguist for my manuscript, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 linguists, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two linguists in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need a proofreader, $50/hr").category).toBe("writing_ops");
});

test("a refused linguist never supplies the category or count", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a linguist")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: not two linguists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: need two linguists, not three tutors")).toMatchObject({ category: "writing_ops", slots: 2 });
});

test("asking for a linguist starts a gig, a question does not", () => {
  expect(isGigCommand("need a linguist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 linguists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a linguist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a copywriter, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a bookseller, $50/hr").category).toBeUndefined();
});
