import { expect, test } from "vitest";
import { gigSlotAnswer, isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("pool cleaner and pool service gigs reach intake like sibling trades", () => {
  expect(isGigCommand("need a pool cleaner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a pool service tech in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a pool cleaner in Brooklyn, $50/hr")).toMatchObject({
    title: "pool cleaner", category: "labor_moving", skills: ["pool_cleaning"],
  });
  expect(parseGigPosting("post a gig: pool service in Brooklyn, $50/hr")).toMatchObject({
    category: "labor_moving", skills: ["pool_cleaning"],
  });
});

test("counted pool roles read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 pool cleaners in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 pool cleaners in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "labor_moving", skills: ["pool_cleaning"],
  });
  expect(parseGigPosting("need two pool cleaners in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("need 2 pool service techs in Brooklyn, $50/hr").slots).toBe(2);
  expect(gigSlotAnswer("two pool cleaners")).toBe(2);
  expect(parseGigPosting("need 2 movers in Brooklyn, not pool cleaners, $50/hr").slots).toBe(2);
});

test("natural pool service offers parse as offering intent", () => {
  expect(parseNaturalGigIntent("I'm a pool cleaner offering pool cleaning services in Brooklyn, $50/hr"))
    .toMatchObject({ side: "offering", category: "labor_moving", skills: ["pool_cleaning"] });
  expect(parseNaturalGigIntent("offering pool cleaning services in Brooklyn, $50/hr"))
    .toMatchObject({ side: "offering", category: "labor_moving", skills: ["pool_cleaning"] });
});

test("pool lookalikes and questions stay out of gig intake", () => {
  expect(isGigCommand("Do you need a pool cleaner?")).toBe(false);
  expect(isGigCommand("need a pool table in Brooklyn, $500")).toBe(false);
  expect(parseNaturalGigIntent("offering carpool services in Brooklyn")).toBeUndefined();
});
