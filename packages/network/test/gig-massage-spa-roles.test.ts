import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a massage therapist or spa attendant request reaches gig intake like other roles", () => {
  expect(isGigCommand("need a massage therapist in Brooklyn, $60/hr")).toBe(true);
  expect(isGigCommand("need a spa attendant in Brooklyn, $30/hr")).toBe(true);
  expect(isGigCommand("need 2 massage therapists in Brooklyn, $60/hr")).toBe(true);
  expect(isGigCommand("need two spa attendants in Brooklyn, $30/hr")).toBe(true);
  expect(isGigCommand("Do you need two massage therapists?")).toBe(false);
});

test("counted massage and spa roles read as slots with their skills", () => {
  expect(parseGigPosting("post a gig: need 2 massage therapists in Brooklyn, $60/hr")).toMatchObject({
    slots: 2, skills: ["massage_therapy"],
  });
  expect(parseGigPosting("need two spa attendants in Brooklyn, $30/hr")).toMatchObject({
    slots: 2, skills: ["spa_attendant"],
  });
  expect(parseGigPosting("need a massage therapist in Brooklyn, $60/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 photographers, not massage therapists, in Brooklyn, $50/hr").skills)
    .toEqual(["photography"]);
});

test("a massage therapist offering therapy reads as a natural gig offer, adult framing does not", () => {
  expect(parseNaturalGigIntent("I'm a massage therapist offering massage therapy in Brooklyn, $60/hr"))
    .toMatchObject({ side: "offering", skills: ["massage_therapy"] });
  expect(parseNaturalGigIntent("I'm a spa attendant offering spa services in Brooklyn, $30/hr"))
    .toMatchObject({ side: "offering", skills: ["spa_attendant"] });
  expect(parseNaturalGigIntent("I'm a massage therapist offering adult massage in Brooklyn, $60/hr"))
    .toBeUndefined();
  expect(isGigCommand("need an adult massage therapist in Brooklyn, $60/hr")).toBe(false);
});
