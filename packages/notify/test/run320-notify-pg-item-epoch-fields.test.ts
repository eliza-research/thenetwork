import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-item-epoch-fields", () => {
  test("notify-pg-item-epoch-fields", async () => {
    const row = { id: 7, dedupe_key: "k", person_id: "p1", app_id: "ntwrk", event_type: "e", subject_id: "s", urgency: "normal", summary: "hi", created_at: new Date(0), expires_at: new Date(0), seen_at: new Date(0), seen_on: "web", notified_at: new Date(0), delivery_id: "ext_1" };
    const sql = Object.assign(async () => [row], { array: (v: unknown) => v });
    const store = new PgNotifyStore(sql as never);
    const [item] = await store.getItems(["inb_7"]);
    expect(item?.expiresAt).toBe(0); expect(item?.seenAt).toBe(0); expect(item?.notifiedAt).toBe(0);
  });
});
