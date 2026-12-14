import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-pending-order-tie", () => {
  test("notify-pg-pending-order-tie", async () => {
    let seen = ""; const sql = async (strings: TemplateStringsArray) => { seen = strings.join(" "); return []; }; const store = new PgNotifyStore(sql as never); expect(await store.pendingDeliveries("p1")).toEqual([]); expect(seen).toContain("order by sent_at, delivery_id");
    expect(seen).toContain("outcome is null");
  });
});
