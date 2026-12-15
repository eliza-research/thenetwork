import { expect, test } from "vitest";
import { detectGigScam, isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a counted gunsmith gig reads like counted carpenter/electrician gigs", () => {
  expect(isGigCommand("need 2 gunsmiths in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 gunsmiths in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("need two gunsmiths in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two gunsmiths in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 gunsmiths in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("Do you need two gunsmiths?")).toBe(false);
});

test("a gunsmith offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a gunsmith offering repair services")).toMatchObject({ side: "offering" });
  expect(parseNaturalGigIntent("I'm a carpenter offering local services")).toMatchObject({ side: "offering" });
});

test("restricted firearms wording stays blocked", () => {
  expect(detectGigScam("guns for sale")).toBe(true);
  expect(detectGigScam("firearms for sale")).toBe(true);
  expect(parseNaturalGigIntent("I'm a gunsmith offering firearms for sale")).toBeUndefined();
});
