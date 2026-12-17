import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bombardonist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a bombardonist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a bombardon player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 bombardonists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two bombardon players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

test("a refused bombardonist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a bombardonist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no bombardonists needed").category).toBeUndefined();
});

test("bombardonist requests start a gig, questions do not", () => {
  expect(isGigCommand("need a bombardonist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a bombardon player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 bombardonists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a bombardonist?")).toBe(false);
});

test("lookalikes and other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bombardonistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
