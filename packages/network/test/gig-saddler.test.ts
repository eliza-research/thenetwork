import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a stated count of saddlers reads as gig slots, digit or spelled", () => {
  expect(parseGigPosting("post a gig: need 2 saddlers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two saddlers in Brooklyn, $50/hr").slots).toBe(2);
});

test("saddler counts reach the same gig intake as carpenter counts", () => {
  expect(isGigCommand("need 2 saddlers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two saddlers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two saddlers?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 carpenters in Brooklyn, $50/hr").slots).toBe(2);
});

test("a saddler offering services reads as a natural gig offerer", () => {
  expect(parseNaturalGigIntent("I'm a saddler booking")?.side).toBe("offering");
  expect(parseNaturalGigIntent("I'm a carpenter booking")?.side).toBe("offering");
});
