import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a dotartist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a dotartist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need dotartists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("dotartists count as gig slots, digit and spelled", () => {
  expect(parseGigPosting("post a gig: need 2 dotartists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two dotartists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a dotartist for 2 slots").slots).toBe(2);
});

test("needing a dotartist starts a gig, a question does not", () => {
  expect(isGigCommand("need a dotartist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 dotartists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a dotartist?")).toBe(false);
});

test("a refused dotartist supplies neither category nor slots", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a dotartist")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: no dotartists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two dotartists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 waiters in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
});
