import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a single carpenter request starts a gig like a handyman request", () => {
  expect(isGigCommand("I need a handyman in Brooklyn $50/hr")).toBe(true);
  expect(isGigCommand("I need a carpenter in Brooklyn $50/hr")).toBe(true);
  expect(isGigCommand("I'm looking for a carpenter in Brooklyn $50/hr")).toBe(true);
  expect(isGigCommand("I need a freelance carpenter $500")).toBe(true);
  expect(parseGigPosting("I need a carpenter in Brooklyn $50/hr").title).toBe("carpenter");
});

test("trade questions and uncounted server requests keep their routing", () => {
  expect(isGigCommand("Do you need a carpenter?")).toBe(false);
  expect(isGigCommand("I need a carpenter?")).toBe(false);
  expect(isGigCommand("need a server for my website")).toBe(false);
});
