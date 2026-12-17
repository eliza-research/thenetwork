import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a tablaist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a tablaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 tablaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two tablaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

test("a refused tablaist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a tablaist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no tablaists needed").category).toBeUndefined();
});

test("tablaist requests start a gig, questions do not", () => {
  expect(isGigCommand("need a tablaist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 tablaists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a tablaist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
