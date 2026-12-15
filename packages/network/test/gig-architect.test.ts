import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("an architect gig starts intake and reads dev_design like a designer gig", () => {
  expect(isGigCommand("need an architect in Brooklyn, $100/hr")).toBe(true);
  expect(parseGigPosting("need an architect in Brooklyn, $100/hr")).toMatchObject({
    title: "architect", category: "dev_design", skills: ["architecture"],
  });
  expect(isGigCommand("need a designer in Brooklyn, $75/hr")).toBe(true);
});

test("counted architects read slots, digit or spelled", () => {
  expect(isGigCommand("need 2 architects in Brooklyn, $100/hr")).toBe(true);
  expect(parseGigPosting("need 2 architects in Brooklyn, $100/hr")).toMatchObject({
    slots: 2, category: "dev_design", skills: ["architecture"],
  });
  expect(isGigCommand("need two architects, remote, $100/hr")).toBe(true);
  expect(parseGigPosting("need two architects, remote, $100/hr")).toMatchObject({
    slots: 2, category: "dev_design", mode: "remote",
  });
  expect(parseGigPosting("post a gig: need an architect in Brooklyn, $100/hr").slots).toBeUndefined();
});

test("an architect offering services reads as a gig offering", () => {
  expect(parseNaturalGigIntent("I'm an architect offering renovation consults")).toMatchObject({
    side: "offering", category: "dev_design", skills: ["architecture"],
  });
});

test("lookalikes and questions do not start architect intake", () => {
  expect(isGigCommand("need an architectx in Brooklyn, $100/hr")).toBe(false);
  expect(isGigCommand("Do you need an architect?")).toBe(false);
  expect(parseGigPosting("post a gig: need an architectx in Brooklyn, $100/hr").category).toBeUndefined();
});
