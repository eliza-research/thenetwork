import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";
import { readFileSync } from "node:fs";

describe("notify-pg-recorddelivery-empty-items", () => {
  test("notify-pg-recorddelivery-empty-items", async () => {
    { const sql = { begin: async () => { throw new Error("must not query"); } }; const store = new PgNotifyStore(sql as never); await expect(store.recordDelivery({ deliveryId: "d1", personId: "p1", itemIds: [], target: "sms", countsTowardCap: true, sentAt: 1000 }, 2)).rejects.toThrow(/at least one item/); }
    { expect(readFileSync(new URL("../src/pg-store.ts", import.meta.url), "utf8")).toContain("recordDeliveryIn"); }
  });
});
