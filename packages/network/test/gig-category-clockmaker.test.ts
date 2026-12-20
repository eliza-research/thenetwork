import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a clockmaker gig reads as labor_moving like a handyman gig", () => {
  expect(parseGigPosting("post a gig: need a clockmaker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need clockmakers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("counted clockmaker forms keep their slots", () => {
  expect(parseGigPosting("post a gig: need 2 clockmakers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two clockmakers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need 1 clockmaker, $50/hr, Brooklyn")).toMatchObject({ category: "labor_moving", slots: 1 });
});

test("bare clock and lookalikes stay uncategorized", () => {
  expect(parseGigPosting("post a gig: need a clock in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a clockmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need clockmaking in Brooklyn, $50/hr").category).toBeUndefined();
});

test("negation and audience handling are inherited from the counted-role machinery", () => {
  expect(parseGigPosting("post a gig: no clockmakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a clockmaker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three clockmakers").slots).toBeUndefined();
  expect(isGigCommand("Do you need two clockmakers?")).toBe(false);
});

test("article-led clockmaker routes into gig posting, question guard kept", () => {
  expect(isGigCommand("need a clockmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a clockmaker in Brooklyn?")).toBe(false);
});

test("hyphenated clockmaker continuations stay outside gig posting", () => {
  expect(isGigCommand("Need two clockmaker-themed mugs")).toBe(false);
  expect(parseGigPosting("post a gig: need two clockmaker-themed mugs").category).toBeUndefined();
});
