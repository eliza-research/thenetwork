import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a translator or interpreter request reaches gig intake like other roles", () => {
  expect(isGigCommand("need a translator in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need an interpreter in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a translator in Brooklyn, $50/hr")).toMatchObject({
    title: "translator", skills: ["translation"],
  });
  expect(parseGigPosting("need an interpreter in Brooklyn, $50/hr")).toMatchObject({
    title: "interpreter", skills: ["interpreting"],
  });
});

test("a stated count of translators or interpreters reads as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 translators in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 translators in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, skills: ["translation"],
  });
  expect(isGigCommand("need two interpreters in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two interpreters in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, skills: ["interpreting"],
  });
  expect(isGigCommand("Do you need two translators?")).toBe(false);
});

test("a translator or interpreter offering services reads as a gig offer", () => {
  expect(parseNaturalGigIntent("I'm a translator offering translation services, $50/hr")).toMatchObject({
    side: "offering", skills: ["translation"],
  });
  expect(parseNaturalGigIntent("I'm an interpreter offering interpreting services, $50/hr")).toMatchObject({
    side: "offering", skills: ["interpreting"],
  });
  expect(parseNaturalGigIntent("offering translation services, $50/hr")).toMatchObject({
    side: "offering", skills: ["translation"],
  });
});

test("existing gig intake is unchanged", () => {
  expect(isGigCommand("need a photographer in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 photographers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "photography", skills: ["photography"],
  });
  expect(parseNaturalGigIntent("I'm a photographer selling portraits, $50/hr")).toMatchObject({
    side: "offering", category: "photography",
  });
  expect(isGigCommand("need a server for my website")).toBe(false);
});
