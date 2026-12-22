import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a switchman gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a switchman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need switchmen in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a switchwoman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need switchwomen in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a switch-man in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need switch-men in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 switchmen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two switchmen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need railroad switching in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need railroad-switching in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need railway switching in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a switchman")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three switchmen").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no switchmen needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no railroad switching needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not railroad switching")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not railway-switching").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a switchmanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need railroad switchingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a switch in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need switching in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a switchman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a switchwoman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a switch-man in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two switchmen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a switchman?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
