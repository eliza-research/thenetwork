import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-itemid-overflow", () => {
  test("notify-pg-itemid-overflow", async () => {
    const store = new PgNotifyStore({} as never); expect(await store.getItems(["inb_99999999999999999999999"])).toEqual([]);
    expect(await store.getItems(["bogus", "inb_0"])).toEqual([]);
  });
});
