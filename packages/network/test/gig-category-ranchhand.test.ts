import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a ranchhand gig reads as labor_moving like an exterminator gig", () => {
  expect(parseGigPosting("post a gig: need a ranchhand in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 ranchhands in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two ranch hands in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a ranch-hand in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a ranch_hand in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a ranch hand in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ranchhand work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ranch-hand-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ranch_hand_working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ranch work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ranch-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ranching work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an exterminator in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a ranchhand")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three ranchhands").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no ranchhands needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no ranchhand work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no ranch work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no ranching needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not ranch work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not ranch-hand-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not ranching work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a ranchhandx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a ranch in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a hand in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a ranchhand in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a ranch-hand in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two ranchhands in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a ranchhand?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
