import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bleacher gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need bleachers for the field").category).toBeUndefined();
  expect(parseGigPosting("post a gig: rent bleachers for the event").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bleacher rental in Brooklyn").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bleacher in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need bleachers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 bleachers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two bleachers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need bleaching in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a bleacher")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three bleachers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no bleachers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no bleaching needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not bleaching")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a bleacherx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need bleachingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need bleach in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a bleacher in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two bleachers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a bleacher?")).toBe(false);
});

test("review regression cases", () => {
  expect(parseGigPosting("post a gig: need 2 bleachers delivered to the field for Saturday's game, $50/hr in Brooklyn").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 bleachers delivered to the field for Saturday's game, $50/hr in Brooklyn").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need bleachers installed at the stadium, $50/hr in Brooklyn").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 bleachers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("singular bleacher seating is not a creative gig", () => {
  expect(parseGigPosting("post a gig: need 1 bleacher installed at the stadium, $50/hr in Brooklyn").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 1 bleacher installed at the stadium, $50/hr in Brooklyn").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bleacher seat delivered, $50/hr in Brooklyn").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bleacher for Saturday's game, $50/hr in Brooklyn").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bleacher in Brooklyn, $50/hr").category).toBe("creative");
});
