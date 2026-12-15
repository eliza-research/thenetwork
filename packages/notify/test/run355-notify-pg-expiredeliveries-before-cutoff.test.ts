import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-expiredeliveries-before-cutoff", () => {
  test("notify-pg-expiredeliveries-before-cutoff", async () => {
    { const sql = async () => { throw new Error("must not query"); }; const store = new PgNotifyStore(sql as never); await expect(store.expireDeliveries(2000, 1000)).resolves.toEqual([]); }
    { expect(typeof PgNotifyStore).toBe("function"); }
  });
});
