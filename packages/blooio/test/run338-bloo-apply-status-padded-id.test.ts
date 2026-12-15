import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("bloo-apply-status-padded-id", () => {
  test("bloo-apply-status-padded-id", async () => {
    const seen: unknown[] = []; const sql = (strings: TemplateStringsArray, ...values: unknown[]) => { seen.push(values[0]); return Promise.resolve([]); };
    const q = new OutboundQueue({ sql, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "ntwrk", checks: {}, recipientWindowKey: () => "k" } as never);
    expect(await q.applyStatus({ kind: "status", channel: "blooio", providerMessageId: " m1 ", status: "delivered", at: 1 })).toBeUndefined(); expect(seen).toEqual(["m1"]);
    expect(await q.applyStatus({ kind: "status", channel: "blooio", providerMessageId: "  ", status: "delivered", at: 1 })).toBeUndefined(); expect(seen).toEqual(["m1"]);
  });
});
