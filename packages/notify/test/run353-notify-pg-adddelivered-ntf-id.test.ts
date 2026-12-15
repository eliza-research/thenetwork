import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-adddelivered-ntf-id", () => {
  test("notify-pg-adddelivered-ntf-id", async () => {
    { const sql = async () => { throw new Error("must not query"); }; const store = new PgNotifyStore(sql as never); await expect(store.addDelivered({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, { deliveryId: "ntf_abc", target: "sms", countsTowardCap: true, sentAt: 1000 })).rejects.toThrow(/ntf_/); }
    { expect(typeof PgNotifyStore).toBe("function"); }
  });
});
