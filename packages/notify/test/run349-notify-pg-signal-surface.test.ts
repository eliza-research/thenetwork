import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";
import { readFileSync } from "node:fs";

describe("notify-pg-signal-surface", () => {
  test("notify-pg-signal-surface", async () => {
    { const sql = async () => { throw new Error("must not query"); }; const store = new PgNotifyStore(sql as never); await expect(store.setActive("p1", "bogus" as never, true)).resolves.toBeUndefined(); await expect(store.touch("", "claude", 2000)).resolves.toBeUndefined(); }
    { expect(readFileSync(new URL("../src/pg-store.ts", import.meta.url), "utf8")).toContain("setActive"); }
  });
});
