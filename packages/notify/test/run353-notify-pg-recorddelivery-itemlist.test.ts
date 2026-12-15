import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-recorddelivery-itemlist", () => {
  test("notify-pg-recorddelivery-itemlist", async () => {
    { const sql = async () => { throw new Error("must not query"); }; const store = new PgNotifyStore(sql as never); await expect(store.recordDelivery({ deliveryId: "d1", personId: "p1", itemIds: "inb_1" as never, target: "sms", countsTowardCap: true, sentAt: 1000 }, 2)).resolves.toBe(false); }
    { expect(typeof PgNotifyStore).toBe("function"); }
  });
});
