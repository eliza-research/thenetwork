import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("counted interior designers read their slot count like sibling trades", () => {
  expect(isGigCommand("need 2 interior designers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two interior designers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 interior designers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two interior designers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "dev_design", skills: ["design"],
  });
});

test("a single interior designer reaches gig intake like a single designer", () => {
  expect(isGigCommand("need an interior designer in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need an interior designer in Brooklyn, $50/hr").slots).toBeUndefined();
});

test("interior designer prices, fractions, lookalikes, and questions are unchanged", () => {
  expect(parseGigPosting("post a gig: $75 interior designer in Brooklyn").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: 2.5 interior designers in Brooklyn").slots).toBeUndefined();
  expect(isGigCommand("need 2 interior designerx in Brooklyn")).toBe(false);
  expect(isGigCommand("Do you need two interior designers?")).toBe(false);
});
