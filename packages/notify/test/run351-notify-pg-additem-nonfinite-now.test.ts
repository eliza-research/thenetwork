import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-additem-nonfinite-now", () => {
  test("notify-pg-additem-nonfinite-now", async () => {
    { const sql = async () => { throw new Error("must not query"); }; const store = new PgNotifyStore(sql as never); await expect(store.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, Number.NaN)).rejects.toThrow(/finite/); }
    { expect(typeof PgNotifyStore).toBe("function"); }
  });
});
