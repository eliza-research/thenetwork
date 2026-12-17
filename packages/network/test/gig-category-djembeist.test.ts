import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a djembeist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a djembeist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a djembéist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 djembéists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("djembeists are counted, started, and refused like other gig roles", () => {
  expect(parseGigPosting("post a gig: need 2 djembeists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two djembéists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("need a djembeist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a djembéist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 djembéists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a tutor, not a djembéist")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: no djembeists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no djembéists needed").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
