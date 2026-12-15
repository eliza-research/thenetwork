import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a stated count of engravers reads as gig slots, digit or spelled", () => {
  expect(parseGigPosting("post a gig: need 2 engravers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two engravers in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("need 2 engravers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two engravers?")).toBe(false);
  expect(parseGigPosting("post a gig: $75 engraver in Brooklyn").slots).toBeUndefined();
});

test("an engraver offering work reads as a natural gig offer, like a carpenter", () => {
  expect(parseNaturalGigIntent("I'm an engraver offering custom work")?.side).toBe("offering");
  expect(parseNaturalGigIntent("I'm a carpenter offering custom work")?.side).toBe("offering");
});
