import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a wedding/marriage officiant or celebrant gig starts intake as event_staff", () => {
  for (const role of ["a wedding officiant", "a marriage officiant", "an officiant", "a celebrant"]) {
    const text = `need ${role} in Brooklyn, $300 fixed`;
    expect(isGigCommand(text)).toBe(true);
    expect(parseGigPosting(text)).toMatchObject({ category: "event_staff", skills: ["officiating"] });
  }
  expect(parseGigPosting("post a gig: need a wedding officiant in Brooklyn, $300 fixed").category).toBe("event_staff");
});

test("counted officiants and celebrants read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 wedding officiants in Brooklyn, $300 fixed")).toBe(true);
  expect(parseGigPosting("need 2 wedding officiants in Brooklyn, $300 fixed")).toMatchObject({
    slots: 2, category: "event_staff", skills: ["officiating"],
  });
  expect(isGigCommand("need two celebrants in Brooklyn, $300 fixed")).toBe(true);
  expect(parseGigPosting("need two celebrants in Brooklyn, $300 fixed").slots).toBe(2);
});

test("an officiant offering ceremonies reads as a gig offerer", () => {
  expect(parseNaturalGigIntent("I'm a wedding officiant offering ceremonies in Brooklyn")?.side).toBe("offering");
  expect(parseNaturalGigIntent("I'm a celebrant offering ceremonies in Brooklyn")?.side).toBe("offering");
});

test("a question or a wedding cake does not start an officiant gig", () => {
  expect(isGigCommand("Do you need a wedding officiant?")).toBe(false);
  expect(isGigCommand("need a wedding cake in Brooklyn, $300 fixed")).toBe(false);
  expect(parseGigPosting("need a wedding cake in Brooklyn, $300 fixed").category).toBeUndefined();
});
