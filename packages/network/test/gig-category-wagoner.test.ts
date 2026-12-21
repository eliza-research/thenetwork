import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a wagoner gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a wagoner in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 wagoners in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two wagoners in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a wagoner")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three wagoners").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no wagoners needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a wagonerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two wagoners in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a wagoner?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need an assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("wagon driver phrasing is labor_moving with slots (review)", () => {
  expect(parseGigPosting("post a gig: need a wagon driver in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 wagon drivers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
});
