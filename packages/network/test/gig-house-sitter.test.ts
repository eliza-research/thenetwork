import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a house sitter, housesitter, home sitter, or home watcher gig starts intake as general_task", () => {
  for (const role of ["house sitter", "house-sitter", "housesitter", "home sitter", "home watcher"]) {
    expect(isGigCommand(`need a ${role} in Brooklyn, $50/day`)).toBe(true);
    expect(parseGigPosting(`need a ${role} in Brooklyn, $50/day`)).toMatchObject({
      category: "general_task", skills: ["house_sitting"],
    });
  }
  expect(isGigCommand("looking for a freelance house-sitter in Brooklyn, $50/day")).toBe(true);
});

test("a stated count of house sitters reads as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 house sitters in Brooklyn, $50/day")).toBe(true);
  expect(parseGigPosting("need 2 house sitters in Brooklyn, $50/day")).toMatchObject({
    slots: 2, category: "general_task", skills: ["house_sitting"],
  });
  expect(parseGigPosting("post a gig: need two house sitters in Brooklyn, $50/day").slots).toBe(2);
  expect(parseGigPosting("need two home watchers in Brooklyn, $50/day").slots).toBe(2);
  expect(parseGigPosting("post a gig: 2 house sitters in Brooklyn, $50/day").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 house sitters, not 3 home watchers, in Brooklyn, $50/day").slots).toBe(2);
});

test("a house sitter offering work reads as a gig offerer", () => {
  expect(parseNaturalGigIntent("I'm a house sitter offering house sitting")).toMatchObject({
    side: "offering", category: "general_task", skills: ["house_sitting"],
  });
  expect(parseNaturalGigIntent("I'm a home watcher offering home watching")?.side).toBe("offering");
  expect(parseNaturalGigIntent("selling house sitting services")?.side).toBe("offering");
  expect(parseNaturalGigIntent("available for house sitting")?.side).toBe("offering");
  expect(parseNaturalGigIntent("available for home watching")?.side).toBe("offering");
});

test("questions, a bare sitter, refusals, and lookalikes do not read as house sitter gigs", () => {
  expect(isGigCommand("Do you need a house sitter?")).toBe(false);
  expect(isGigCommand("need a sitter in Brooklyn, $50/day")).toBe(false);
  expect(isGigCommand("need a house sitterx in Brooklyn, $50/day")).toBe(false);
  expect(parseGigPosting("need 2 house sitterx in Brooklyn, $50/day").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: not a house sitter, need a photographer in Brooklyn, $50/hr")).toMatchObject({
    category: "photography", skills: ["photography"],
  });
});
