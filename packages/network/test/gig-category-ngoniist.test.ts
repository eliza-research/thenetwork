import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a ngoniist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a ngoniist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 ngoniists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a ngoni player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need two ngoni players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("ngoniist count, refusal, and start intent", () => {
  expect(parseGigPosting("post a gig: need two ngoniists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a ngoniist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no ngoniists needed").category).toBeUndefined();
  expect(isGigCommand("need a ngoniist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 ngoniists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a ngoniist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
