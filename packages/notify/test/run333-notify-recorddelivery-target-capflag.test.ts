import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-recorddelivery-target-capflag", () => {
  test("notify-recorddelivery-target-capflag", async () => {
    const store = new MemoryNotifyStore(); const base = { deliveryId: "ext_1", personId: "p1", itemIds: [], target: "claude", countsTowardCap: false, sentAt: 1000 }; await expect(store.recordDelivery({ ...base, target: "bogus" } as never, 2)).rejects.toThrow(/target/); await expect(store.recordDelivery({ ...base, countsTowardCap: "yes" } as never, 2)).rejects.toThrow(/countsTowardCap/);
    await expect(store.recordDelivery(base as never, 2)).resolves.toBe(true); const pg = new PgNotifyStore({} as never); await expect(pg.recordDelivery({ ...base, target: "bogus" } as never, 2)).rejects.toThrow(/target/); await expect(pg.recordDelivery({ ...base, countsTowardCap: "yes" } as never, 2)).rejects.toThrow(/countsTowardCap/);
  });
});
