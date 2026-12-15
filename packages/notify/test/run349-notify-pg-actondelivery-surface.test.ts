import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";
import { readFileSync } from "node:fs";

describe("notify-pg-actondelivery-surface", () => {
  test("notify-pg-actondelivery-surface", async () => {
    { const sql = async () => { throw new Error("must not query"); }; const store = new PgNotifyStore(sql as never); await expect(store.actOnDelivery("d1", "bogus" as never, 2000)).resolves.toBe(false); }
    { expect(readFileSync(new URL("../src/pg-store.ts", import.meta.url), "utf8")).toContain("actOnDelivery"); }
  });
});
