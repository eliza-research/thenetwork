import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a hedger gig reads as labor_moving like a gardener gig", () => {
  expect(parseGigPosting("post a gig: need a hedger in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hedgers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 hedgers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two hedgers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need hedge trimming in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hedge-trimming in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hedge cutting in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hedge-cutting in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a hedger")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three hedgers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no hedgers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no hedge trimming needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no hedge-cutting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not hedge trimming")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not hedge-cutting").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a hedgerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a hedge in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a hedger in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two hedgers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a hedger?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
