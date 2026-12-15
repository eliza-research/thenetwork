import { describe, expect, test } from "vitest";
import { parseBlooioWebhook } from "../src/blooio/webhook.ts";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("bloo-safety-action-case", () => {
  test("bloo-safety-action-case", async () => {
    const ev = parseBlooioWebhook(JSON.stringify({ type: "safety.state_changed", data: { action: " PAUSE ", previous_action: "None" } }), 1000);
    expect(ev).toMatchObject({ kind: "safety", action: "pause", previousAction: "none" });
    const seen: unknown[][] = []; const sql = (strings: TemplateStringsArray, ...values: unknown[]) => { seen.push(values); return Promise.resolve([]); };
    const q = new OutboundQueue({ sql, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "ntwrk", checks: {}, recipientWindowKey: () => "k" } as never);
    await q.setLineSafety(" PAUSE "); expect(seen[0]).toContain("pause");
  });
});
