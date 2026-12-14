import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-recorddelivery-malformed-items", () => {
  test("notify-pg-recorddelivery-malformed-items", async () => {
    const sql = Object.assign(async () => [], { array: (v: unknown) => v, begin: async (fn: (tx: unknown) => unknown) => fn(sql) });
    const store = new PgNotifyStore(sql as never);
    const delivery = (itemIds: string[]) => ({ deliveryId: "ext_1", personId: "p1", itemIds, target: "imessage", countsTowardCap: false, sentAt: 1000 }) as never;
    expect(() => store.recordDelivery(delivery(["inb_1", "bogus"]), 2)).toThrow(/inb_/);
    await expect(store.recordDelivery(delivery(["inb_1"]), 2)).resolves.toBe(false);
  });
});
