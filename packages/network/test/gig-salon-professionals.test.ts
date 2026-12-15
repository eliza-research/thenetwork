import { expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { parseExchangeCommand } from "../src/exchange.ts";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("salon professionals read as creative gigs like a stylist", () => {
  for (const role of ["esthetician", "cosmetologist", "beautician"]) {
    expect(parseGigPosting(`post a gig: need an ${role} in Brooklyn, $50/hr`).category).toBe("creative");
    expect(isGigCommand(`need a ${role}`)).toBe(true);
    expect(parseGigPosting(`need 2 ${role}s $50/hr`)).toMatchObject({ category: "creative", slots: 2 });
    expect(parseNaturalGigIntent(`I'm an ${role} offering facials`)).toMatchObject({ side: "offering", category: "creative" });
    expect(classify(`I'm an ${role} offering facials`).desireId).toBe("offer_local_service");
    const ex = parseExchangeCommand(`I'm an ${role} offering facials`, { age: 27, source: "thread", defaultCity: "nyc" });
    expect(ex.kind).toBe("command");
  }
});

test("a bare salon chair does not become a beauty gig", () => {
  expect(parseGigPosting("post a gig: need a salon chair in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a salon chair")).toBe(false);
});
