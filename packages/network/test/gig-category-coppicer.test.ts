import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a coppicer gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need a coppicer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need coppicers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a coppice-worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need coppice-workers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a coppice worker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need coppice workers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 coppicers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two coppice-workers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a coppicer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring coppicers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 coppicers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two coppicers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for coppicers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need coppicing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a coppicer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three coppicers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no coppicers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no coppicing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not coppicing")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: coppicers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: coppicers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: coppicers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a coppicer is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a coppice-worker isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: coppicers not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: coppicers no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: coppicers will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: coppicers won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: coppicing is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: coppicing isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: coppicing is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a coppicerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need coppicingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need coppice in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a worker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a coppicer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need coppicers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for coppice-workers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a coppicer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring coppicers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 coppicers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two coppicers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two coppicers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a coppicer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("never-refused coppicers do not set the category", () => {
  expect(parseGigPosting("post a gig: coppicers are never needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: coppicing is never needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: coppicers will never be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: coppicers won't ever be needed").category).toBeUndefined();
});
