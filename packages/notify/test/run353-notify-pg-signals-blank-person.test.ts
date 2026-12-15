import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-signals-blank-person", () => {
  test("notify-pg-signals-blank-person", async () => {
    { const sql = async () => { throw new Error("must not query"); }; const store = new PgNotifyStore(sql as never); await expect(store.signals("")).resolves.toEqual([]); }
    { expect(typeof PgNotifyStore).toBe("function"); }
  });
});
