import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an indexer gig reads as writing_ops like a proofreader gig", () => {
  expect(parseGigPosting("post a gig: need an indexer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 indexers in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two indexers in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need a proofreader in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an indexer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three indexers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no indexers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an indexerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two indexers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an indexer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("indexing activity form reads as writing_ops", () => {
  expect(parseGigPosting("post a gig: need indexing for a 300-page book, $50/hr").category).toBe("writing_ops");
});
