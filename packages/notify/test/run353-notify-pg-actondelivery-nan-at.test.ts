import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-actondelivery-nan-at", () => {
  test("notify-pg-actondelivery-nan-at", async () => {
    { const sql = async () => { throw new Error("must not query"); }; const store = new PgNotifyStore(sql as never); await expect(store.actOnDelivery("d1", "sms", Number.NaN)).resolves.toBe(false); }
    { expect(typeof PgNotifyStore).toBe("function"); }
  });
});
