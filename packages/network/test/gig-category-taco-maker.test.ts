import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a taco maker gig reads as event_staff like a bartender gig", () => {
  expect(parseGigPosting("post a gig: need a taco maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need taco makers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a taco-maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need taco-makers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 taco makers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two taco-makers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a taco maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: hiring taco makers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: hiring 2 taco makers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two taco makers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: looking for taco makers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need taco making in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need taco-making in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("hiring taco makers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a taco maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three taco makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper for two taco makers").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper for two taco makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper for a taco maker").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no taco makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no taco making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no taco-making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not taco making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: taco makers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: taco makers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: taco makers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a taco maker is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a taco-maker isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: taco makers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: taco makers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: taco makers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: taco makers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: taco makers will never be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: taco makers won't ever be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: taco making is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: taco-making isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: three taco makers in Brooklyn aren't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: three taco makers in Brooklyn aren't needed").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need three taco makers in Brooklyn")).toMatchObject({ category: "event_staff", slots: 3 });
  expect(parseGigPosting("post a gig: need a taco makerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need taco makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a taco in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a taco maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need taco maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need taco makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for taco-makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need taco making in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a taco maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring taco makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 taco makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two taco makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two taco makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a taco maker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
