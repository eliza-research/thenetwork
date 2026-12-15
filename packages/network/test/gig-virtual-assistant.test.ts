import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a qualified assistant role starts gig intake like a bare assistant", () => {
  expect(isGigCommand("need an assistant in Brooklyn, $30/hr")).toBe(true);
  expect(isGigCommand("need a virtual assistant in Brooklyn, $30/hr")).toBe(true);
  expect(isGigCommand("need a personal assistant in Brooklyn, $30/hr")).toBe(true);
  expect(isGigCommand("looking for an executive assistant, $30/hr remote")).toBe(true);
  expect(isGigCommand("need a virtual assistant?")).toBe(false);
});

test("counted qualified assistants read as slots in writing_ops", () => {
  expect(isGigCommand("need 2 virtual assistants in Brooklyn, $30/hr")).toBe(true);
  expect(parseGigPosting("need 2 virtual assistants in Brooklyn, $30/hr"))
    .toMatchObject({ slots: 2, category: "writing_ops" });
  expect(parseGigPosting("need two personal assistants in Brooklyn, $30/hr"))
    .toMatchObject({ slots: 2, category: "writing_ops" });
  expect(parseGigPosting("need a virtual assistant in Brooklyn, $30/hr"))
    .toMatchObject({ title: "virtual assistant", category: "writing_ops" });
});
