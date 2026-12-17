import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a cornuist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a cornuist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 cornuists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two cornuists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

test("a refused cornuist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a cornuist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no cornuists needed").category).toBeUndefined();
});

test("cornuist requests start a gig, questions do not", () => {
  expect(isGigCommand("need a cornuist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 cornuists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a cornuist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
