import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a stated bookbinder count reads as gig slots like a carpenter count", () => {
  expect(isGigCommand("need 2 bookbinders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two bookbinders in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 bookbinders in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two bookbinders in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 carpenters in Brooklyn, $50/hr").slots).toBe(2);
});

test("a bookbinder offering services reads as a gig offerer like a tailor", () => {
  expect(parseNaturalGigIntent("I'm a bookbinder offering book repair")?.side).toBe("offering");
  expect(parseNaturalGigIntent("I'm a tailor offering alterations")?.side).toBe("offering");
});

test("a question about bookbinders is not a gig command", () => {
  expect(isGigCommand("Do you need two bookbinders?")).toBe(false);
});
