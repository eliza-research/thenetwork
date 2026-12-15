import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a stated count of millers reads as gig slots like other trades", () => {
  expect(parseGigPosting("post a gig: need 2 millers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two millers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 carpenters in Brooklyn, $50/hr").slots).toBe(2);
});

test("miller counts reach the same gig intake as carpenter counts", () => {
  expect(isGigCommand("need 2 millers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two millers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two millers?")).toBe(false);
});

test("a miller offering services reads as a natural gig offer like a carpenter", () => {
  expect(parseNaturalGigIntent("I'm a miller offering milling services")).toMatchObject({ side: "offering" });
  expect(parseNaturalGigIntent("I'm a carpenter offering carpentry services")).toMatchObject({ side: "offering" });
});
