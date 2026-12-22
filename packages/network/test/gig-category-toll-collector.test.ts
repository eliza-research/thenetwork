import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a toll collector gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a toll collector in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need toll collectors in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a toll-collector in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need toll-collectors in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 toll collectors in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two toll-collectors in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need toll collecting in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need toll-collecting in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need toll collection in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a toll collector")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three toll collectors").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no toll collectors needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no toll collecting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not toll collecting")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: toll collectors are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: toll collectors aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: toll collectors are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a toll collector is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: toll collecting is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: toll-collecting isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: toll collection is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a toll collectorx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need toll collectingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a toll in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a collector in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a toll collector in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need toll collectors in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for toll-collectors in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a toll collector in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring toll collectors in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 toll collectors in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two toll collectors in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two toll collectors in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a toll collector?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("postposed refusal without copula does not supply category", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, toll collectors not needed").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: toll collectors no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: toll collectors no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, toll collectors no longer needed")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: toll collectors not required").category).toBeUndefined();
});
