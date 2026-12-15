import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("personal/wardrobe stylist and personal shopper requests read as gig commands", () => {
  expect(isGigCommand("need a personal stylist in Brooklyn, $60/hr")).toBe(true);
  expect(isGigCommand("looking for a wardrobe stylist in Brooklyn, $60/hr")).toBe(true);
  expect(isGigCommand("need a personal shopper in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 personal stylists in Brooklyn, $60/hr")).toBe(true);
  expect(isGigCommand("need two wardrobe stylists in Brooklyn, $60/hr")).toBe(true);
  expect(isGigCommand("need 2 personal shoppers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two personal stylists?")).toBe(false);
});

test("counted stylist/shopper roles read as slots with creative category and styling skill", () => {
  expect(parseGigPosting("need 2 personal stylists in Brooklyn, $60/hr")).toMatchObject({
    slots: 2, category: "creative", skills: ["styling"],
  });
  expect(parseGigPosting("post a gig: need two wardrobe stylists in Brooklyn, $60/hr")).toMatchObject({
    slots: 2, category: "creative", skills: ["styling"],
  });
  expect(parseGigPosting("need 2 personal shoppers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative", skills: ["styling"],
  });
  expect(parseGigPosting("need a personal shopper in Brooklyn, $50/hr").category).toBe("creative");
});

test("stylist/shopper self-offerings read as natural gig intent", () => {
  expect(parseNaturalGigIntent("I'm a personal stylist offering wardrobe help")).toMatchObject({
    side: "offering", category: "creative",
  });
  expect(parseNaturalGigIntent("I'm a wardrobe stylist offering fittings")).toMatchObject({
    side: "offering", category: "creative",
  });
  expect(parseNaturalGigIntent("I'm a personal shopper offering shopping help")).toMatchObject({
    side: "offering", category: "creative",
  });
});
