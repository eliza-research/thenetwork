import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a gondolier gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a gondolier in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 gondoliers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two gondoliers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a gondolier request starts a gig command, a question does not", () => {
  expect(isGigCommand("need a gondolier in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 gondoliers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a gondolier?")).toBe(false);
});

test("a refused gondolier and lookalikes do not supply the category", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a gondolier").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a gondola in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a gondolierx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 gondoliersx in Brooklyn, $50/hr").category).toBeUndefined();
});
