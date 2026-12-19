import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("PgNotifyStore item id spelling", () => {
  test("a non-canonical or out-of-int8 id matches nothing instead of reading another item or throwing", async () => {
    // Any SQL call fails the test: these ids must be rejected before a query is built.
    const store = new PgNotifyStore((() => { throw new Error("sql must not be called"); }) as never);
    await expect(store.getItems(["inb_001", "inb_0", "inb_99999999999999999999"])).resolves.toEqual([]);
  });
});
