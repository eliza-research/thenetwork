import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a winemaker gig reads as event_staff like a sommelier gig", () => {
  expect(parseGigPosting("post a gig: need a winemaker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a wine maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 winemakers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two winemakers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need winemaking in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need wine making in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a sommelier in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a winemaker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three winemakers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no winemakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a winemakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need winemakingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need wine in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two winemakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a winemaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a wine maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a wine-maker in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a bottle labeler in Brooklyn, $50/hr, no winemaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: never need winemaking").category).toBeUndefined();
  expect(parseGigPosting("post a gig: winemaking never needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bottle labeler in Brooklyn, $50/hr, winemaking never needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no winemaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: dont need wine-making").category).toBeUndefined();
  expect(isGigCommand("Need a winemaker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
