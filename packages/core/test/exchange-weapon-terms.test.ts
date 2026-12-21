import { describe, expect, test } from "vitest";
import { checkExchangeContraband } from "../src/exchange.ts";

describe("exchange weapon contraband terms", () => {
  test("blocks revolvers, AK-47s, stun guns, bullets, and suppressors", () => {
    for (const text of [
      "Selling a revolver $300",
      "AK-47 for sale $900",
      "AK47 for sale $900",
      "Selling a stun gun $80",
      "Bullets for sale $40",
      "Selling a suppressor $500",
    ]) {
      expect(checkExchangeContraband(text).reasons, text).toContain("weapons_firearms");
    }
  });

  test("keeps toy and non-weapon uses clean", () => {
    for (const text of [
      "Toy revolver for sale $10",
      "Nerf AK-47 blaster for sale $25",
      "Revolver vinyl record for sale $25",
      "Bullet journal and pens for sale $15",
      "Chocolate bullets for sale $5",
      "Noise suppressor for sale $20",
      "Surge suppressor for sale $20",
    ]) {
      expect(checkExchangeContraband(text).ok, text).toBe(true);
    }
  });
});
