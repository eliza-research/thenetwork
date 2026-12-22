import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a sawmaker gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a sawmaker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need sawmakers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a saw maker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a saw-maker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 saw makers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two saw makers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need sawmaking in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need saw making in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need saw-making in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a saw maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three saw makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no saw makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no sawmaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no saw making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not saw making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not saw-making").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a sawmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need saw makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a saw in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a saw maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a sawmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two saw makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a saw maker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("bare-plural sawmaker requests start a gig", () => {
  expect(isGigCommand("need sawmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for saw makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring sawmakers in Brooklyn, $50/hr")).toBe(true);
});
