import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("bloo-collected-conflict", () => {
  test("bloo-collected-conflict", async () => {
    const base = { sql: {}, clock: { now: () => 0 }, provider: {}, checks: {}, recipientWindowKey: () => "k", line: "+15550000000", app: "app" };
    const makeTx = (stored?: string) => { let row: any; const tx: any = async (...args: any[]) => { if (args[0] && !Array.isArray(args[0])) { row = args[0]; return row; } const q = args[0].join(" "); return q.includes("insert") ? [] : [{ fingerprint: stored ?? row.fingerprint, line: stored === "other-line" ? "+15559999999" : row.line, network_id: row.network_id ?? null }]; }; tx.array = (v: unknown) => v; return tx; };
    const item = { id: "c1", memberId: "m1", to: "+15551111111", kind: "reply" as const, text: "hi" };
    await expect(new OutboundQueue(base as never).recordCollected(makeTx("other"), [item])).rejects.toThrow(/reused/);
    await expect(new OutboundQueue(base as never).recordCollected(makeTx(), [item])).resolves.toBeUndefined();
    await expect(new OutboundQueue(base as never).recordCollected(makeTx("other-line"), [item])).rejects.toThrow(/reused/);
  });
});
