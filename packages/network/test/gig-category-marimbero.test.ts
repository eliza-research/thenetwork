import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a marimbero gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a marimbero in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted marimberos read as slots and reach gig intake", () => {
  expect(parseGigPosting("post a gig: need 2 marimberos in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(parseGigPosting("post a gig: need two marimberos in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("need a marimbero in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 marimberos in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a marimbero?")).toBe(false);
});

test("a refused marimbero does not set category or slots", () => {
  expect(parseGigPosting("post a gig: need 2 photographers, not 2 marimberos in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "photography" });
});

test("a marimba or a marimbero lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a marimba in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a marimberox in Brooklyn, $50/hr").category).toBeUndefined();
});
