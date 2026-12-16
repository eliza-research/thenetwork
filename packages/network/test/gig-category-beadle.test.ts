import { expect, test } from "vitest";
import { gigSlotAnswer, isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a beadle gig reads as event_staff like a hostess or server gig", () => {
  expect(parseGigPosting("post a gig: need a beadle in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 beadles in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a hostess in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a server in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the counted beadle request determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 1 beadle, $50/hr, Brooklyn")).toMatchObject({ category: "event_staff", slots: 1 });
  expect(parseGigPosting("post a gig: need two beadles in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(gigSlotAnswer("2 beadles")).toBe(2);
  expect(gigSlotAnswer("two beadles")).toBe(2);
});

test("a refused beadle never supplies the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a beadle")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no beadles needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two beadles, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: need a tutor for beadles").category).toBe("tutoring");
});

test("a beadle request starts a gig, a question or refusal does not", () => {
  expect(isGigCommand("need a beadle in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two beadles in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a beadle?")).toBe(false);
  expect(isGigCommand("We don't need a beadle in Brooklyn, $50/hr")).toBe(false);
});

test("a beadle lookalike does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a beadlex in Brooklyn, $50/hr").category).toBeUndefined();
});
