import { describe, expect, it, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a steeplejack gig reads as labor_moving like a roofer gig", () => {
  expect(parseGigPosting("post a gig: need a steeplejack in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 steeplejacks in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two steeplejacks in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a roofer in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a steeplejack")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three steeplejacks").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no steeplejacks needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a steeplejackx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two steeplejacks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a steeplejack?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need an electrician in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("spaced/hyphenated spelling also reads as labor_moving with counted slots", () => {
  expect(parseGigPosting("post a gig: need a steeple-jack in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 steeple-jacks in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two steeple-jacks in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
});

describe("steeplejack assistant head noun", () => {
  it("classifies a steeplejack's assistant as writing_ops", () => {
    expect(parseGigPosting("post a gig: need a steeplejack's assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
  });
  it("classifies counted steeplejack assistants as writing_ops with slots", () => {
    const parsed = parseGigPosting("post a gig: need 2 steeplejack assistants in Brooklyn, $50/hr");
    expect(parsed.category).toBe("writing_ops");
    expect(parsed.slots).toBe(2);
  });
  it("still classifies a plain steeplejack as labor_moving", () => {
    expect(parseGigPosting("post a gig: need a steeplejack in Brooklyn, $50/hr").category).toBe("labor_moving");
  });
});
