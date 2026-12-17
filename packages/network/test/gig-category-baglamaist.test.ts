import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a baglamaist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a baglamaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a bağlamaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 bağlamaists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("baglamaists are counted, started, and refused like other gig roles", () => {
  expect(parseGigPosting("post a gig: need 2 baglamaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two bağlamaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("need a baglamaist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a bağlamaist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 bağlamaists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a tutor, not a bağlamaist")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: no baglamaists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no bağlamaists needed").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
