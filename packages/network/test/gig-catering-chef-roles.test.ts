import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("caterer, chef, and baker requests reach gig intake like bartender requests", () => {
  expect(isGigCommand("need a caterer in Brooklyn, $40/hr")).toBe(true);
  expect(isGigCommand("need a private chef in Brooklyn, $60/hr")).toBe(true);
  expect(isGigCommand("looking for a chef in Brooklyn, $60/hr")).toBe(true);
  expect(isGigCommand("need a baker in Brooklyn, $40/hr")).toBe(true);
  expect(parseGigPosting("need a private chef in Brooklyn, $60/hr")).toMatchObject({
    title: "private chef", category: "event_staff",
  });
  expect(parseGigPosting("need a baker in Brooklyn, $40/hr").category).toBe("event_staff");
});

test("counted caterers, chefs, and bakers read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 caterers in Brooklyn, $40/hr")).toBe(true);
  expect(parseGigPosting("need 2 caterers in Brooklyn, $40/hr")).toMatchObject({ slots: 2, category: "event_staff" });
  expect(parseGigPosting("need two caterers in Brooklyn, $40/hr")).toMatchObject({ slots: 2, category: "event_staff" });
  expect(parseGigPosting("need 2 chefs in Brooklyn, $60/hr")).toMatchObject({ slots: 2, category: "event_staff" });
  expect(parseGigPosting("need two chefs in Brooklyn, $60/hr")).toMatchObject({ slots: 2, category: "event_staff" });
  expect(parseGigPosting("need 2 bakers in Brooklyn, $40/hr")).toMatchObject({ slots: 2, category: "event_staff" });
  expect(parseGigPosting("post a gig: caterers in Brooklyn, $40/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: chefs in Brooklyn, $60/hr").category).toBe("event_staff");
});

test("a chef offering carries the event_staff category", () => {
  expect(parseNaturalGigIntent("I'm a chef offering private dinners in Brooklyn")).toMatchObject({
    side: "offering", category: "event_staff",
  });
});

test("questions and role lookalikes do not read as catering gigs", () => {
  expect(isGigCommand("Do you need two caterers?")).toBe(false);
  expect(isGigCommand("need a catererx in Brooklyn, $40/hr")).toBe(false);
  expect(parseGigPosting("need a catererx in Brooklyn, $40/hr").category).toBeUndefined();
  expect(parseGigPosting("need a chefx in Brooklyn, $60/hr").category).toBeUndefined();
});
