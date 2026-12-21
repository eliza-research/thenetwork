import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a mentalist gig reads as creative like a magician gig", () => {
  expect(parseGigPosting("post a gig: need a mentalist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 mentalists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two mentalists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need mentalism in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need mentalist work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need mentalist-work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need mentalist working in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a mentalist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three mentalists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no mentalists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no mentalism needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no mentalist work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not mentalism")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not mentalist work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not mentalist-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a mentalistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need mentalismx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mental note in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a mentalist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two mentalists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a mentalist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
