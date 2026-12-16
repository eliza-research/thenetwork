import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a footman gig reads as event_staff like a waiter or server gig", () => {
  expect(parseGigPosting("post a gig: need a footman in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 footmen in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two footmen in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a waiter in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("a footman request starts a gig command, a question does not", () => {
  expect(isGigCommand("need a footman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 footmen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a footman?")).toBe(false);
});

test("a refused footman and lookalikes do not supply the category", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a footman").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a foot in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a footmanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 footmenx in Brooklyn, $50/hr").category).toBeUndefined();
});
