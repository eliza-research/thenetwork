import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-getitems-duplicate-ids", () => {
  test("notify-pg-getitems-duplicate-ids", async () => {
    { const row = { id: 1, dedupe_key: "k", person_id: "p1", app_id: "ntwrk", event_type: "update", subject_id: "s1", urgency: "normal", summary: "hi", created_at: new Date(1000) }; const sql = Object.assign(async () => [row], { array: (x: unknown) => x }); const store = new PgNotifyStore(sql as never); await expect(store.getItems(["inb_1", "inb_1"])).resolves.toHaveLength(1); }
    { const row = { id: 1, dedupe_key: "k", person_id: "p1", app_id: "ntwrk", event_type: "update", subject_id: "s1", urgency: "normal", summary: "hi", created_at: new Date(1000) }; const sql = Object.assign(async () => [row], { array: (x: unknown) => x }); const store = new PgNotifyStore(sql as never); await expect(store.getItems(["inb_1"])).resolves.toHaveLength(1); }
  });
});
