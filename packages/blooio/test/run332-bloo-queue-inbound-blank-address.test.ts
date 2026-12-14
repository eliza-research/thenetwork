import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("bloo-queue-inbound-blank-address", () => {
  test("bloo-queue-inbound-blank-address", async () => {
    let calls = 0; const sql = async () => { calls++; return []; }; const q = new OutboundQueue({ sql, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "app", checks: {}, recipientWindowKey: () => "k" } as never); expect(await q.inbound("   ")).toBe(0); expect(calls).toBe(0);
    const sql2 = async () => [{ id: "r1" }]; const q2 = new OutboundQueue({ sql: sql2, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "app", checks: {}, recipientWindowKey: () => "k" } as never); expect(await q2.inbound("+12125550102")).toBe(1);
  });
});
