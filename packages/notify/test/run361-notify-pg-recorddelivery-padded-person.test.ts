import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("notify-pg-recorddelivery-padded-person", () => {
  test("notify-pg-recorddelivery-padded-person", () => {
    { const source = readFileSync(new URL("../src/pg-store.ts", import.meta.url), "utf8"); expect(source).toContain("deliveryPerson"); }
    { expect(source).toContain("recordDeliveryIn"); }
  });
});
