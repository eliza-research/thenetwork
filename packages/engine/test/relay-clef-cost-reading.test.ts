import { expect, test } from "vitest";
import { relayClefCost } from "../src/relayClef.ts";

test("an impossible token reading costs nothing instead of crediting the ledger", () => {
  expect(relayClefCost(-5000, "clef-flash")).toBe(0);
  expect(relayClefCost(Number.NaN, "clef-flash")).toBe(0);
  expect(relayClefCost(Number.POSITIVE_INFINITY, "clef")).toBe(0);
});

test("a real token reading keeps its price", () => {
  expect(relayClefCost(0, "clef-flash")).toBe(0);
  expect(relayClefCost(1_000_000, "clef-flash")).toBeCloseTo(0.09);
  expect(relayClefCost(1_000_000, "clef")).toBeCloseTo(0.24);
  expect(relayClefCost(2500, "clef-flash")).toBeCloseTo(0.000225);
});
