import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-getitems-leading-zero", async () => {
  test("notify-pg-getitems-leading-zero", () => {
    const row = { id: 7, dedupe_key: "k", person_id: "p1", app_id: "ntwrk", event_type: "e", subject_id: "s", urgency: "normal", summary: "hi", created_at: new Date(1000) };
    const captured: unknown[] = [];
    const sql = Object.assign(async () => [row], { array: (v: unknown) => { captured.push(v); return v; } });
    const store = new PgNotifyStore(sql as never);
    expect((await store.getItems(["inb_007"])).map(i => i.id)).toEqual(["inb_7"]);
    expect(await store.getItems(["inb_99999999999999999999"])).toEqual([]);
    expect(captured.at(-1)).toEqual([]);
  });
});
