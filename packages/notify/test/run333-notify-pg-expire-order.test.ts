import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-expire-order", () => {
  test("notify-pg-expire-order", async () => {
    let seen = ""; const sql = async (strings: TemplateStringsArray) => { seen = strings.join(" "); return []; }; const store = new PgNotifyStore(sql as never); expect(await store.expireDeliveries(2000, 3000)).toEqual([]); expect(seen).toContain("order by sent_at, delivery_id");
    expect(seen).toContain("outcome = 'ignored'");
  });
});
