import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a panpiper gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a panpiper in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 panpipers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two panpipers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted panpipers start a gig, refused panpipers do not supply category or count", () => {
  expect(isGigCommand("need 2 panpipers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a panpiper")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no panpipers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two panpipers, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("Do you need two panpipers?")).toBe(false);
});

test("a panpiper audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three panpipers").slots).toBeUndefined();
  expect(parseGigPosting("need a panpiper to serve 12 people").slots).toBeUndefined();
});
