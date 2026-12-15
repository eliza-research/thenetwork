import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a butcher gig reads like a caterer or bartender gig", () => {
  expect(isGigCommand("need a butcher in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a butcher in Brooklyn, $50/hr")).toMatchObject({
    title: "butcher", category: "event_staff", skills: ["butchering"],
  });
  expect(parseGigPosting("need a butcher in Brooklyn, $50/hr").slots).toBeUndefined();
});

test("a stated count of butchers reads as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 butchers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 butchers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "event_staff", skills: ["butchering"],
  });
  expect(isGigCommand("need two butchers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need two butchers in Brooklyn, $50/hr").slots).toBe(2);
});

test("a butcher offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a butcher offering local services")?.side).toBe("offering");
});

test("a question, a lookalike, or a refused butcher does not read as a butcher gig", () => {
  expect(isGigCommand("Do you need two butchers?")).toBe(false);
  expect(isGigCommand("need a butcherx in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("post a gig: need a butcherx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 photographers, no butchers, $50/hr")).toMatchObject({
    slots: 2, category: "photography", skills: ["photography"],
  });
});
