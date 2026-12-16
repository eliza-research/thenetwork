import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a contralto gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a contralto in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 contraltos in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("contralto counts, start commands, and refusals are read", () => {
  expect(parseGigPosting("post a gig: need 2 contraltos in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two contraltos in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("need a contralto in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 contraltos in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a contralto?")).toBe(false);
  expect(parseGigPosting("post a gig: not two contraltos, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no contraltos needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for contraltos").category).toBe("tutoring");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
