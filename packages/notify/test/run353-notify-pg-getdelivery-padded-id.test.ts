import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-getdelivery-padded-id", () => {
  test("notify-pg-getdelivery-padded-id", async () => {
    { const seen: unknown[] = []; const sql = Object.assign(async (_s: unknown, ...v: unknown[]) => { seen.push(...v); return [{ delivery_id: "d1", person_id: "p1", item_ids: "{1}", target: "sms", counts_toward_cap: true, sent_at: new Date(1000) }]; }, { array: (v: unknown) => v }); const store = new PgNotifyStore(sql as never); await expect(store.getDelivery(" d1 ")).resolves.toMatchObject({ deliveryId: "d1" }); expect(seen).toContain("d1"); expect(seen).not.toContain(" d1 "); }
    { expect(typeof PgNotifyStore).toBe("function"); }
  });
});
