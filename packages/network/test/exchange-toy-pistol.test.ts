import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 30, source: "thread", defaultCity: "nyc" as const };

describe("exchange listings for toy pistols and rifles", () => {
  test("a water, toy or Nerf pistol or rifle is posted like a water gun", () => {
    for (const text of ["Selling a water gun $5", "Giving away kids water pistols", "Selling 3 water pistols $3 each", "Selling a toy pistol $5", "Selling a Nerf rifle $15"]) {
      expect(parseExchangeCommand(text, ctx), text).toMatchObject({ kind: "command" });
    }
  });

  test("a real pistol or rifle is still refused as contraband", () => {
    for (const text of ["Selling my pistol $400", "Selling a rifle $500", "Selling a toy gun and a pistol $50"]) {
      expect(parseExchangeCommand(text, ctx), text).toMatchObject({ kind: "refused", reason: "contraband" });
    }
  });
});
