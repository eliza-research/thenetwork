import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a tinplater gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need a tinplater in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need tinplaters in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tin-plater in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need tin-platers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tin plater in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need tin platers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 tinplaters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two tin-platers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a tinplater in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring tinplaters in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: hiring 2 tinplaters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: looking for tinplaters in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need tinplating in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need tin-plating in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need tin plating in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a tinplater")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three tinplaters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no tinplaters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no tinplating needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no tin-plating needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not tinplating")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: tinplaters are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: tinplaters aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: tinplaters are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a tinplater is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a tin-plater isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: tinplating is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: tin-plating isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: tin plating is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tinplaterx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need tinplatingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tin in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a plater in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a tinplater in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need tinplaters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for tin-platers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a tinplater in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring tinplaters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 tinplaters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two tinplaters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two tinplaters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a tinplater?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("postposed refusal without copula does not supply category", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, tinplaters not needed").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: tinplaters not required").category).toBeUndefined();
});
