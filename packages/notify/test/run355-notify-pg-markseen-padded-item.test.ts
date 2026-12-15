import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-markseen-padded-item", () => {
  test("notify-pg-markseen-padded-item", async () => {
    { const sql = Object.assign(async () => [{ id: 1 }], { array: (v: unknown) => v }); const store = new PgNotifyStore(sql as never); await expect(store.markSeen("p1", "sms", 2000, [" inb_1 "])).resolves.toEqual(["inb_1"]); }
    { expect(typeof PgNotifyStore).toBe("function"); }
  });
});
