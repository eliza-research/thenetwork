import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a meat cutter gig reads as event_staff like a bartender gig", () => {
  expect(parseGigPosting("post a gig: need a meat cutter in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need meat cutters in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a meat-cutter in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 meat cutters in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two meat cutters in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need meat cutting in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need meat-cutting in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a meat cutter")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three meat cutters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no meat cutters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no meat cutting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not meat cutting")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not meat-cutting").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: meat cutters are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: meat cutting is not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a meat cutterx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need meat cuttingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need meat in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a cutter in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a meat cutter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a meat-cutter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two meat cutters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a meat cutter?")).toBe(false);
});

test("hiring and bare-plural meat cutter forms", () => {
  expect(isGigCommand("need meat cutters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a meat cutter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring meat cutters in Brooklyn, $50/hr")).toBe(true);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
