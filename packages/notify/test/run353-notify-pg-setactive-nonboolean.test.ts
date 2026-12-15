import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-setactive-nonboolean", () => {
  test("notify-pg-setactive-nonboolean", async () => {
    { const sql = async () => { throw new Error("must not query"); }; const store = new PgNotifyStore(sql as never); await expect(store.setActive("p1", "claude", "yes" as never)).rejects.toThrow(/boolean/); }
    { expect(typeof PgNotifyStore).toBe("function"); }
  });
});
