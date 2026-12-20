import { describe, expect, it, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a capmaker gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a capmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 capmakers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two capmakers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a capmaker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three capmakers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no capmakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a capmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two capmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a capmaker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("spaced/hyphenated spelling also reads as creative with counted slots", () => {
  expect(parseGigPosting("post a gig: need a cap maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 cap makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two cap makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

describe("capmaker assistant head noun", () => {
  it("classifies a capmaker's assistant as writing_ops", () => {
    expect(parseGigPosting("post a gig: need a capmaker's assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
  });
  it("classifies counted capmaker assistants as writing_ops with slots", () => {
    const parsed = parseGigPosting("post a gig: need 2 capmaker assistants in Brooklyn, $50/hr");
    expect(parsed.category).toBe("writing_ops");
    expect(parsed.slots).toBe(2);
  });
  it("still classifies a plain capmaker as creative", () => {
    expect(parseGigPosting("post a gig: need a capmaker in Brooklyn, $50/hr").category).toBe("creative");
  });
});
