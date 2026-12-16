import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a ukulelist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a ukulelist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 ukulelists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a ukulele player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 ukulele players in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("ukulelist counts, start commands, and refusals are read", () => {
  expect(parseGigPosting("post a gig: need 2 ukulelists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two ukulelists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 ukulele players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two ukulele players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("need a ukulelist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 ukulelists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a ukulele player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 ukulele players in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a ukulelist?")).toBe(false);
  expect(isGigCommand("Need a ukulele player?")).toBe(false);
  expect(parseGigPosting("post a gig: not two ukulelists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: not two ukulele players, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no ukulelists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no ukulele players needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for ukulelists").category).toBe("tutoring");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
