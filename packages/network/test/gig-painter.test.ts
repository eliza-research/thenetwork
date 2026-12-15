import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a painter or house painter request starts a gig like other counted roles", () => {
  expect(isGigCommand("need a painter to paint my house in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a house painter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 house painters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two house painters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a house painter?")).toBe(false);
});

test("a house painter gig reads as labor_moving with slots and a painting skill", () => {
  expect(parseGigPosting("post a gig: need 2 house painters in Brooklyn, $50/hr"))
    .toMatchObject({ category: "labor_moving", slots: 2, skills: ["painting"] });
  expect(parseGigPosting("post a gig: need a house painter in Brooklyn, $50/hr"))
    .toMatchObject({ category: "labor_moving", skills: ["painting"] });
});

test("a house painter offering painting services is a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a house painter offering painting services in Brooklyn, $50/hr"))
    .toMatchObject({ side: "offering", category: "labor_moving", skills: ["painting"] });
  expect(parseNaturalGigIntent("I'm offering painting services in Brooklyn, $50/hr"))
    .toMatchObject({ side: "offering", category: "labor_moving", skills: ["painting"] });
});

test("a mural painter stays creative and is not a house-painting gig command", () => {
  expect(isGigCommand("need a mural painter in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("post a gig: need a mural painter in Brooklyn, $50/hr").category).toBe("creative");
});
