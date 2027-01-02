import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 30, source: "thread", defaultCity: "nyc" as const };

describe("exchange listings for counterfeit detectors", () => {
  test("a counterfeit bill detector or checker is posted", () => {
    for (const text of ["Selling a counterfeit bill detector pen $5", "Selling a counterfeit money detector $25", "Selling 10 counterfeit detection pens $2 each", "Selling a UV counterfeit-bill checker $15", "Selling a counterfeit bill-detector pen $5", "Selling a counterfeit bill\u2011detector pen $5", "Selling a COUNTERFEIT BILL DETECTOR PEN $5", "Selling a UV detector for counterfeit bills $15", "Selling a detector pen for counterfeit money $5", "Selling a UV light that detects counterfeit bills $12", "Selling a counterfeit bill verifier $20"]) {
      expect(parseExchangeCommand(text, ctx), text).toMatchObject({ kind: "command" });
    }
  });

  test("counterfeit goods are still refused as contraband", () => {
    for (const text of ["Selling counterfeit bills $50", "Selling counterfeit Nike sneakers $40", "Selling a counterfeit detector pen and counterfeit bills $60", "Selling counterfeit pens $10", "Selling a detector and counterfeit bills $30"]) {
      expect(parseExchangeCommand(text, ctx), text).toMatchObject({ kind: "refused", reason: "contraband" });
    }
  });
});
