import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a dockhand gig reads as labor_moving like an exterminator gig", () => {
  expect(parseGigPosting("post a gig: need a dockhand in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 dockhands in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two dockhands in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a dock-hand in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a dock_hand in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a dock hand in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need dockhand work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need dock-hand-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need dock_hand_working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an exterminator in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a dockhand")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three dockhands").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no dockhands needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no dockhand work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not dockhand work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not dock-hand-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a dockhandx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a dock in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a hand in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a dockhand in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a dock-hand in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two dockhands in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a dockhand?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
