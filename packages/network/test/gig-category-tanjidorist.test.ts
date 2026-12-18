import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a tanjidorist gig reads as creative like other traditional performers", () => {
  expect(parseGigPosting("post a gig: need a tanjidorist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 tanjidorists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two tanjidorists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: tanjidor performance in Brooklyn, $50/hr").category).toBe("creative");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor for two tanjidorists").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: no tanjidorists needed").category).toBeUndefined();
  expect(isGigCommand("Need two tanjidorists?")).toBe(false);
});
