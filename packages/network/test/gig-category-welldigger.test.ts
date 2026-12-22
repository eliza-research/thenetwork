import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a well digger gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a welldigger in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need welldiggers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a well digger in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a well-digger in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 well diggers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two well-diggers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need welldigging in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need well digging in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need well-digging in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a well digger")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three well diggers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no well diggers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no welldigging needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no well digging needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no well-digging needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not well digging")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not well-digging").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a welldiggerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need well diggingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a well in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a digger in Brooklyn, $50/hr").category).toBeUndefined();
});

test("bare-plural and hiring start forms are gig commands", () => {
  expect(isGigCommand("need a well digger in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need welldiggers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for well diggers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("seeking well-diggers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring welldiggers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring well diggers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a well-digger in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two well diggers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a well digger?")).toBe(false);
  expect(isGigCommand("Hiring well diggers?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("postposed refusal does not assign the category", () => {
  expect(parseGigPosting("post a gig: well diggers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: well diggers not needed").category).toBeUndefined();
});
