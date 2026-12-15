import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a wheelwright gig reads like a handyman gig", () => {
  expect(isGigCommand("need a wheelwright in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a wheelwright in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("counted wheelwrights read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 wheelwrights in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 wheelwrights in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(isGigCommand("need two wheelwrights in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two wheelwrights in Brooklyn, $50/hr").slots).toBe(2);
});

test("a wheelwright offering work reads as a gig offering", () => {
  expect(parseNaturalGigIntent("I'm a wheelwright offering wheel repairs")).toMatchObject({ side: "offering", category: "labor_moving" });
});

test("a question about wheelwrights is not a gig command", () => {
  expect(isGigCommand("Do you need two wheelwrights?")).toBe(false);
});
