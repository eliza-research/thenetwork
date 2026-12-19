import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an archluteist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need an archluteist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 archluteists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("need two archluteists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: no archluteists needed").category).toBeUndefined();
  expect(isGigCommand("Need an archluteist?")).toBe(false);
  expect(isGigCommand("We don't need an archluteist in Brooklyn, $50/hr")).toBe(false);
});
