import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a wickerworker gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a wickerworker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need wickerworkers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a wicker worker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a wicker-worker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 wickerworkers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two wicker workers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need wickerwork in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need wicker work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need wicker-work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need wicker working in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need wicker-working in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need wicker weaving in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need wicker-weaving in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a wickerworker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three wickerworkers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no wickerworkers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no wickerwork needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no wicker work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no wicker weaving needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not wickerwork")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not wicker-weaving").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a wickerworkerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need wickerworkx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need wicker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a worker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a wickerworker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a wicker worker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two wickerworkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a wickerworker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
