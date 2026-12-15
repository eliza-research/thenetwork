import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-inserttoken-window", () => {
  test("notify-pg-inserttoken-window", async () => {
    { const sql = async () => { throw new Error("must not query"); }; const store = new PgNotifyStore(sql as never); await expect(store.insertToken({ token: "T-7F3K9Q", personId: "p1", itemIds: ["inb_1"], issuedAt: 2000, expiresAt: 2000 })).resolves.toBe(false); }
    { expect(typeof PgNotifyStore).toBe("function"); }
  });
});
