import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-inserttoken-itemids", () => {
  test("notify-pg-inserttoken-itemids", () => {
    const sql = Object.assign(async () => [{ token: "T-7F3K9Q" }], { array: (v: unknown) => v });
    const store = new PgNotifyStore(sql as never);
    const t = { token: "T-7F3K9Q", personId: "p1", issuedAt: 1000, expiresAt: 2000 };
    await expect(store.insertToken({ ...t, itemIds: ["bogus"] } as never)).rejects.toThrow(/inb_/);
    await expect(store.insertToken({ ...t, itemIds: ["inb_1"] } as never)).resolves.toBe(true);
  });
});
