import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a snowplow operator gig reads as labor_moving like a landscaper gig", () => {
  expect(parseGigPosting("post a gig: need a snowplow operator in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a snow-plow operator in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a snow plow operator in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a snowplow driver in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a snow removal operator in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a snow-removal operator in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a snow remover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 snowplow operators in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two snowplow operators in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need snow removal in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need snow-removal in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need snow plowing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need snowplowing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need snow-plowing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need snow shoveling in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need snow-shoveling in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a landscaper in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a snowplow operator")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three snowplow operators").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no snowplow operators needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no snow removal needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no snow-removal needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no snow plowing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not snow shoveling")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a snowplow operatorx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need snow removalx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a snowplow in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an operator in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a snowplow operator in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a snow-plow driver in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a snow remover in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two snowplow operators in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a snowplow operator?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
