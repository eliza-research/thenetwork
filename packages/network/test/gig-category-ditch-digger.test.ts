import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a ditch digger gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need a ditch digger in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ditch diggers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a ditch-digger in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ditch-diggers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a ditchdigger in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ditchdiggers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 ditch diggers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two ditch-diggers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a ditch digger in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring ditch diggers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 ditch diggers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for ditch diggers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ditch digging in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ditch-digging in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ditchdigging in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a ditch digger")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three ditch diggers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no ditch diggers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no ditch digging needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no ditch-digging needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not ditch digging")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: ditch diggers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: ditch diggers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: ditch diggers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a ditch digger is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a ditch-digger isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: ditch digging is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: ditch-digging isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: ditchdigging is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a ditch diggerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need ditch diggingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a ditch in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a digger in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a ditch digger in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need ditch diggers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for ditch-diggers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a ditch digger in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring ditch diggers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 ditch diggers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two ditch diggers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two ditch diggers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a ditch digger?")).toBe(false);
});

test("ditch diggers named as the audience do not set the category", () => {
  expect(parseGigPosting("post a gig: need a helper for three ditch diggers in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: looking for three ditch diggers in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
