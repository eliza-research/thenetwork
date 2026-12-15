import { expect, test } from "vitest";
import { parseNaturalGigIntent } from "../src/gigs.ts";

test("a freelance photographer offering work reads as a natural gig offerer", () => {
  expect(parseNaturalGigIntent("I'm a freelance photographer offering wedding photography")).toMatchObject({
    side: "offering", category: "photography", skills: ["photography"],
  });
  expect(parseNaturalGigIntent("I am a freelance photographer booking headshots")).toMatchObject({
    side: "offering", category: "photography",
  });
  expect(parseNaturalGigIntent("I'm a freelance tutor offering math help")).toMatchObject({
    side: "offering", category: "tutoring",
  });
});

test("existing natural gig offerer readings are unchanged", () => {
  expect(parseNaturalGigIntent("I'm a photographer selling portraits")).toMatchObject({
    side: "offering", category: "photography",
  });
  expect(parseNaturalGigIntent("I'm a freelance photographer")).toBeUndefined();
  expect(parseNaturalGigIntent("I'm a freelance photographer offering portraits, wire transfer")).toBeUndefined();
});
