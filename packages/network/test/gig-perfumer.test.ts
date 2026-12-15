import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a perfumer gig reads as creative like other craft roles", () => {
  expect(parseGigPosting("post a gig: need a perfumer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 perfumers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a stated perfumer count reads as slots, digit or spelled", () => {
  expect(parseGigPosting("post a gig: need 2 perfumers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two perfumers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a perfumer in Brooklyn, $50/hr").slots).toBeUndefined();
});

test("perfumer requests reach gig intake like other counted trades", () => {
  expect(isGigCommand("need a perfumer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 perfumers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two perfumers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two perfumers?")).toBe(false);
  expect(isGigCommand("need a perfume for my sister")).toBe(false);
});

test("a perfumer offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a perfumer offering custom scents in Brooklyn"))
    .toMatchObject({ side: "offering", category: "creative" });
  expect(parseNaturalGigIntent("I'm a tailor offering alterations in Brooklyn"))
    .toMatchObject({ side: "offering" });
});
