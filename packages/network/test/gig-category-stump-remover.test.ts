import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a stump remover gig reads as labor_moving like an exterminator gig", () => {
  expect(parseGigPosting("post a gig: need a stump remover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 stump removers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two stump removers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a stump-remover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a stump_remover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need stump removal in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need stump-removal in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need stump_removing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an exterminator in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a stump remover")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three stump removers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no stump removers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no stump removal needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not stump removal")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not stump-removal").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a stump removerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a stump in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a remover in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a stump remover in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a stump-remover in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two stump removers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a stump remover?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
