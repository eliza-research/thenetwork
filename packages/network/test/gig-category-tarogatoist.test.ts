import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a tarogatoist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a tarogatoist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 tarogatoists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two tarogatoists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("tarogatoist gig commands start, questions and refusals do not", () => {
  expect(isGigCommand("need a tarogatoist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 tarogatoists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a tarogatoist?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 tutors, not a tarogatoist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no tarogatoists needed").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
