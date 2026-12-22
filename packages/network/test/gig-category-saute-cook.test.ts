import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a saute cook gig reads as event_staff like a bartender gig", () => {
  expect(parseGigPosting("post a gig: need a saute cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need saute cooks in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a sauté cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a saute-cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 saute cooks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two saute cooks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need saute cooking in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need saute-cooking in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need sautéing in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a saute cook")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three saute cooks").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no saute cooks needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no saute cooking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no sautéing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not saute cooking")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not saute-cooking").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a saute cookx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need sauteingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a saute in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a cook in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a saute cook in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a sauté cook in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a saute-cook in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two saute cooks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a saute cook?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
