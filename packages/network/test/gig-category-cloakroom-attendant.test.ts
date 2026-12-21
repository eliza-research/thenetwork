import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a cloakroom attendant gig reads as event_staff like a coat check gig", () => {
  expect(parseGigPosting("post a gig: need a cloakroom attendant in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 cloakroom attendants in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two cloakroom attendants in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need cloakroom service in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a coat check in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a cloakroom attendant")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three cloakroom attendants").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no cloakroom attendants needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a cloakroom attendantx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a cloakroom in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two cloakroom attendants in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a cloakroom attendant?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
