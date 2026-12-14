import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("blooio-queue-parked-leaks-limit", () => {
  test("blooio-queue-parked-leaks-limit", async () => {
    const limits: unknown[] = []; const sql = (strings: TemplateStringsArray, ...values: unknown[]) => { limits.push(values[values.length - 1]); return Promise.resolve([]); }; const q = new OutboundQueue({ sql, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "ntwrk", checks: {}, recipientWindowKey: () => "k" } as never); await q.parkedLeaks(Number.NaN); await q.parkedLeaks(-5); await q.parkedLeaks(2.9); expect(limits).toEqual([200, 0, 2]);
    const limits2: unknown[] = []; const sql2 = (strings: TemplateStringsArray, ...values: unknown[]) => { limits2.push(values[values.length - 1]); return Promise.resolve([]); }; const q2 = new OutboundQueue({ sql: sql2, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "ntwrk", checks: {}, recipientWindowKey: () => "k" } as never); await q2.parkedLeaks(50); expect(limits2).toEqual([50]);
  });
});
