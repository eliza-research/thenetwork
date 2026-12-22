import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a pizza maker gig reads as event_staff like a bartender gig", () => {
  expect(parseGigPosting("post a gig: need a pizza maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need pizza makers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a pizza-maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 pizza makers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two pizza makers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need pizza making in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need pizza-making in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a pizza maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three pizza makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no pizza makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no pizza making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no pizza-making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not pizza making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not pizza-making").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a pizza makerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need pizza makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a pizza in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
});

test("bare-plural pizza maker postings are gig commands", () => {
  expect(isGigCommand("need pizza makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for pizza makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring pizza makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a pizza maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two pizza makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need pizza makers?")).toBe(false);
  expect(isGigCommand("Hiring pizza makers?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("hiring pizza maker forms start a gig", () => {
  expect(isGigCommand("hiring a pizza maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring pizza maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring pizza makers in Brooklyn, $50/hr")).toBe(true);
});
