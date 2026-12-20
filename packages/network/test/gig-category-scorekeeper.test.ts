import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a scorekeeper gig reads as event_staff like an usher gig", () => {
  expect(parseGigPosting("post a gig: need a scorekeeper in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 scorekeepers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two scorekeepers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need an usher in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a scorekeeper")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three scorekeepers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no scorekeepers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a scorekeeperx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two scorekeepers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a scorekeeper?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("alternate spelling: score keeper / score-keeper", () => {
  expect(parseGigPosting("post a gig: need a score keeper in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 score-keepers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two score keepers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
});
