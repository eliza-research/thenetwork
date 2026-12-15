import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("hatter gigs start intake like stylist gigs", () => {
  expect(isGigCommand("i need a hatter in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("i need a hatter in Brooklyn, $50/hr")).toMatchObject({
    category: "creative",
    skills: ["hatter"],
  });
});

test("counted hatters read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 hatters in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 hatters in Brooklyn, $50/hr")).toMatchObject({
    slots: 2,
    category: "creative",
    skills: ["hatter"],
  });
  expect(parseGigPosting("need two hatters in Brooklyn, $50/hr").slots).toBe(2);
});

test("a hatter offering services reads as a gig offering", () => {
  expect(parseNaturalGigIntent("i'm a hatter offering hat services")).toMatchObject({
    side: "offering",
    category: "creative",
    skills: ["hatter"],
  });
});

test("questions, refusals, and lookalikes stay excluded", () => {
  expect(isGigCommand("do you need a hatter?")).toBe(false);
  expect(isGigCommand("i need a hat in Brooklyn")).toBe(false);
  const refused = parseGigPosting("need 2 movers, no hatters, in Brooklyn, $50/hr");
  expect(refused.slots).toBe(2);
  expect(refused.skills ?? []).not.toContain("hatter");
});
