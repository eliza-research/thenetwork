import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-pendingdeliveries-blank-person", () => {
  test("notify-pg-pendingdeliveries-blank-person", async () => {
    { const sql = async () => { throw new Error("must not query"); }; const store = new PgNotifyStore(sql as never); await expect(store.pendingDeliveries("  ")).resolves.toEqual([]); }
    { expect(typeof PgNotifyStore).toBe("function"); }
  });
});
