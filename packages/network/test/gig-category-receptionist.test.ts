import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a receptionist gig reads as event_staff like check-in staff", () => {
  expect(parseGigPosting("post a gig: need a receptionist in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need check-in staff in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("receptionists are counted, started, and refused like other gig roles", () => {
  expect(parseGigPosting("post a gig: need 2 receptionists in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two receptionists in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a receptionist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no receptionists needed").category).toBeUndefined();
  expect(isGigCommand("need a receptionist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 receptionists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a receptionist?")).toBe(false);
});

test("a receptionist lookalike does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a receptionistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a receptionistx in Brooklyn")).toBe(false);
});
