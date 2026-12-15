import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-getitems-padded-id", () => {
  test("notify-pg-getitems-padded-id", async () => {
    { const sql = Object.assign(async () => [{ id: 1, dedupe_key: "k", person_id: "p1", app_id: "ntwrk", event_type: "update", subject_id: "s1", urgency: "normal", summary: "hi", created_at: new Date(1000) }], { array: (v: unknown) => v }); const store = new PgNotifyStore(sql as never); await expect(store.getItems([" inb_1 "])).resolves.toMatchObject([{ id: "inb_1" }]); }
    { expect(typeof PgNotifyStore).toBe("function"); }
  });
});
