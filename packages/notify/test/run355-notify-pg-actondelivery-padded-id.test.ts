import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-actondelivery-padded-id", () => {
  test("notify-pg-actondelivery-padded-id", async () => {
    { const seen: unknown[] = []; const sql = Object.assign(async (_s: unknown, ...v: unknown[]) => { seen.push(...v); return [{ delivery_id: "d1" }]; }, { array: (v: unknown) => v }); const store = new PgNotifyStore(sql as never); await expect(store.actOnDelivery(" d1 ", "sms", 2000)).resolves.toBe(true); expect(seen).toContain("d1"); expect(seen).not.toContain(" d1 "); }
    { expect(typeof PgNotifyStore).toBe("function"); }
  });
});
