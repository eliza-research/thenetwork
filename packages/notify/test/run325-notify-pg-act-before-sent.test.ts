import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-act-before-sent", () => {
  test("notify-pg-act-before-sent", async () => {
    const queries: string[] = [];
    const sql = Object.assign(async (strings: string[]) => { queries.push(strings.join("?")); return [{ delivery_id: "ext_1" }]; }, { array: (v: unknown) => v });
    const store = new PgNotifyStore(sql as never);
    await expect(store.actOnDelivery("ext_1", "imessage", 1000)).resolves.toBe(true);
    expect(queries[0]).toContain("sent_at <=");
  });
});
