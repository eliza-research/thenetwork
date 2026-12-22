import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a crabber gig reads as labor_moving like a gardener gig", () => {
  expect(parseGigPosting("post a gig: need a crabber in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need crabbers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 crabbers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two crabbers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a crabber in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring crabbers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 crabbers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two crabbers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for crabbers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need crabbing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a crabber")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three crabbers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no crabbers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no crabbing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not crabbing")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: crabbers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: crabbers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: crabbers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a crabber is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a crabber isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: crabbers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: crabbers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: crabbers never needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: crabbers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: crabbers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: crabbers will no longer be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: crabbing is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: crabbing isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: crabbing is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a crabberx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need crabbingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need crab in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a crabber in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need crabbers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for crabbers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a crabber in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring crabbers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 crabbers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two crabbers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two crabbers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a crabber?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("bare singular crabber is a gig command", () => {
  expect(isGigCommand("need crabber in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("seeking crabber in Brooklyn")).toBe(true);
});
