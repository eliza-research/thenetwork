import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a cajonist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a cajonist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a cajónist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 cajónists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("cajonists are counted, started, and refused like other gig roles", () => {
  expect(parseGigPosting("post a gig: need 2 cajonists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two cajónists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("need a cajonist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a cajónist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 cajónists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a tutor, not a cajónist")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: no cajonists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no cajónists needed").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
