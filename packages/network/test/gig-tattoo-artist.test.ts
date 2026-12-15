import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a tattoo artist request reaches gig intake like a photographer request", () => {
  expect(isGigCommand("need a tattoo artist in Brooklyn, $80/hr")).toBe(true);
  expect(isGigCommand("need a photographer in Brooklyn, $80/hr")).toBe(true);
  expect(parseGigPosting("need a tattoo artist in Brooklyn, $80/hr")).toMatchObject({
    title: "tattoo artist", category: "creative", skills: ["tattooing"],
  });
  expect(parseGigPosting("post a gig: need a tattoo artist in Brooklyn, $80/hr").category).toBe("creative");
});

test("a stated tattoo artist count reads as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 tattoo artists in Brooklyn, $80/hr")).toBe(true);
  expect(isGigCommand("need two tattoo artists in Brooklyn, $80/hr")).toBe(true);
  expect(isGigCommand("Do you need two tattoo artists?")).toBe(false);
  expect(parseGigPosting("need 2 tattoo artists in Brooklyn, $80/hr")).toMatchObject({
    slots: 2, category: "creative", skills: ["tattooing"],
  });
  expect(parseGigPosting("need two tattoo artists in Brooklyn, $80/hr").slots).toBe(2);
  expect(parseGigPosting("need a tattoo artist in Brooklyn, $80/hr").slots).toBeUndefined();
});

test("a tattoo artist offering work reads as a gig offerer like a barber", () => {
  expect(parseNaturalGigIntent("I'm a tattoo artist offering custom tattoos, $80/hr in Brooklyn")).toMatchObject({
    side: "offering", category: "creative", skills: ["tattooing"],
  });
  expect(parseNaturalGigIntent("I'm a barber offering haircuts, $40/hr in Brooklyn")?.side).toBe("offering");
});
