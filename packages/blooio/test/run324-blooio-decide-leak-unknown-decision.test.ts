import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("blooio-decide-leak-unknown-decision", () => {
  test("blooio-decide-leak-unknown-decision", async () => {
    let calls = 0; const sql = async () => { calls++; return []; }; const q = new OutboundQueue({ sql, clock: { now: () => 0 }, provider: {}, line: "+15551234567", app: "app", checks: {}, recipientWindowKey: () => "k" } as never); await expect(q.decideLeak("x", "release " as never, "staff")).rejects.toThrow("unknown leak decision"); await expect(q.decideLeak("x", "drop", "  ")).rejects.toThrow("requires an actor"); expect(calls).toBe(0);
    await expect(q.decideLeak("missing", "drop", "staff")).resolves.toBeUndefined();
  });
});
