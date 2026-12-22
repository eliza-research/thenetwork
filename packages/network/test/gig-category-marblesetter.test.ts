import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a marble setter gig reads as labor_moving like a tiler gig", () => {
  expect(parseGigPosting("post a gig: need a marblesetter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need marblesetters in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a marble setter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a marble-setter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 marble setters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two marble setters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need marblesetting in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need marble setting in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need marble-setting in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tiler in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a marble setter")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three marble setters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no marble setters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no marblesetting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no marble setting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not marble setting")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not marble-setting").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a marblesetterx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need marble settingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need marble in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a setter in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a marble setter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a marblesetter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two marble setters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a marble setter?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
