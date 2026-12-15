import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a need-a-barista text starts a gig like need-a-bartender", () => {
  expect(isGigCommand("need a barista in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a bartender in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a barista in Brooklyn")).toBe(true);
});

test("a counted barista request starts a gig and reads its slots", () => {
  expect(isGigCommand("need 2 baristas in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 baristas in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two baristas in Brooklyn, $50/hr").slots).toBe(2);
});

test("barista lookalikes do not start a gig", () => {
  expect(isGigCommand("need a baristax in Brooklyn, $50/hr")).toBe(false);
  expect(isGigCommand("need 2 baristax in Brooklyn, $50/hr")).toBe(false);
});
