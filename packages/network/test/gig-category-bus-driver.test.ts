import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bus driver gig reads as event_staff like a chauffeur gig", () => {
  expect(parseGigPosting("post a gig: need a bus driver in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bus-driver in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 bus drivers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two bus-drivers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a bus driver")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three bus drivers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no bus drivers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bus driverx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two bus drivers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a bus driver?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need an assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("closed busdriver spelling reads as event_staff", () => {
  expect(parseGigPosting("post a gig: need a busdriver in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 busdrivers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
});
