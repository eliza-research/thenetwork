import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("counted lifeguard gigs read their slot count like sibling trades", () => {
  expect(parseGigPosting("post a gig: need 2 lifeguards in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two lifeguards in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 1 lifeguard in Brooklyn, $50/hr").slots).toBe(1);
  expect(isGigCommand("need 2 lifeguards in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two lifeguards in Brooklyn, $50/hr")).toBe(true);
});

test("a lifeguard offering reads as a gig offering like a carpenter", () => {
  expect(parseNaturalGigIntent("i'm a lifeguard offering pool safety")?.side).toBe("offering");
  expect(parseNaturalGigIntent("i am a lifeguard available for weekend shifts")?.side).toBe("offering");
  expect(parseNaturalGigIntent("i'm a carpenter offering repairs")?.side).toBe("offering");
});

test("uncounted, lookalike, price, fractional, and question lifeguard mentions keep their reading", () => {
  expect(parseGigPosting("post a gig: need a lifeguard in Brooklyn, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 lifeguardx in Brooklyn, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: $75 lifeguard in Brooklyn").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2.5 lifeguards in Brooklyn, $50/hr").slots).toBeUndefined();
  expect(isGigCommand("Do you need two lifeguards?")).toBe(false);
});
