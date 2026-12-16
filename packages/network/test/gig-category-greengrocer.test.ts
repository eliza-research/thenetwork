import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a greengrocer gig reads as event_staff like a caterer gig", () => {
  expect(parseGigPosting("post a gig: need a greengrocer in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 greengrocers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two greengrocers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a caterer in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("a greengrocer request starts a gig command, a question does not", () => {
  expect(isGigCommand("need a greengrocer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 greengrocers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a greengrocer?")).toBe(false);
});

test("a refused greengrocer and lookalikes do not supply the category", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a greengrocer").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need greens in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a greengrocerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 greengrocersx in Brooklyn, $50/hr").category).toBeUndefined();
});
