import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a hoopmaker gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a hoopmaker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hoopmakers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a hoop maker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a hoop-maker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 hoop makers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two hoop makers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need hoopmaking in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hoop making in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hoop-making in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a hoop maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three hoop makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no hoop makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no hoopmaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no hoop making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not hoop making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not hoop-making").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a hoopmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need hoop makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a hoop in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a hoop maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a hoopmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two hoop makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a hoop maker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("bare-plural hoopmaker requests start a gig", () => {
  expect(isGigCommand("need hoopmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for hoop makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring hoopmakers in Brooklyn, $50/hr")).toBe(true);
});
