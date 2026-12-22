import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a marine engineer gig reads as labor_moving like a mechanic gig", () => {
  expect(parseGigPosting("post a gig: need a marine engineer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need marine engineers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a marine-engineer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 marine engineers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two marine engineers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need marine engineering in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need marine-engineering in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mechanic in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a marine engineer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three marine engineers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no marine engineers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no marine engineering needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not marine engineering")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not marine-engineering").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a marine engineerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need marine engineeringx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a marine in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an engineer in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a marine engineer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a marine-engineer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two marine engineers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a marine engineer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
