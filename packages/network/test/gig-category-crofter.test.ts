import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a crofter gig reads as labor_moving like a gardener gig", () => {
  expect(parseGigPosting("post a gig: need a crofter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need crofters in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 crofters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two crofters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need crofting in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a crofter")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three crofters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no crofters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no crofting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not crofting")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a crofterx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need croftingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a croft in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a crofter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two crofters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a crofter?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
