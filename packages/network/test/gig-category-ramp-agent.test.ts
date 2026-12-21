import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a ramp agent gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a ramp agent in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a ramp-agent in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an airport ramp agent in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an airport ramp-agent in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 ramp agents in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two airport ramp agents in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need ramp handling in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ramp-handling in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need airport ramp handling in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ramp operations in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ramp-operation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a ramp agent")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three ramp agents").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no ramp agents needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no ramp handling needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no airport ramp handling needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no ramp operations needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not ramp handling")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not ramp operations")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a ramp agentx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need ramp handlingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a ramp in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an agent in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a ramp agent in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need an airport ramp agent in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two ramp agents in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a ramp agent?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
