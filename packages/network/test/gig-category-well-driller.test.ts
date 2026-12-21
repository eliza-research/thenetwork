import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a well driller gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a well driller in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a well-driller in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a water well driller in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a water-well driller in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 well drillers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two water well drillers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need well drilling in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need well-drilling in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need water well drilling in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need water-well drilling in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a well driller")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three well drillers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no well drillers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no well drilling needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no water well drilling needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not well drilling")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a well drillerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need well drillingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a driller in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a well in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a well driller in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a water well driller in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two well drillers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a well driller?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
