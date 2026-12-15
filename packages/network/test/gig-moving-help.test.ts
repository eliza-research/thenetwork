import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("moving help and moving helper gigs start intake like mover gigs", () => {
  expect(isGigCommand("need moving help in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for moving help in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a moving helper in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need moving help in Brooklyn, $50/hr"))
    .toMatchObject({ title: "moving help", category: "labor_moving" });
  expect(parseGigPosting("need a moving helper in Brooklyn, $50/hr"))
    .toMatchObject({ title: "moving helper", category: "labor_moving" });
});

test("counted moving helpers read their slots, digit or spelled", () => {
  expect(isGigCommand("need 2 moving helpers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two moving helpers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 moving helpers in Brooklyn, $50/hr"))
    .toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("need two moving helpers in Brooklyn, $50/hr"))
    .toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("gig: 2 moving helpers in Brooklyn, $50/hr"))
    .toMatchObject({ title: "moving helpers", slots: 2, category: "labor_moving" });
});

test("moving help guards and mover regression", () => {
  expect(isGigCommand("need moving help?")).toBe(false);
  expect(isGigCommand("I don't need moving help")).toBe(false);
  expect(isGigCommand("need a mover in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 movers in Brooklyn, $50/hr"))
    .toMatchObject({ slots: 2, category: "labor_moving" });
});
