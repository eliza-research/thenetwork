import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("blooio-queue-drain-limit-nonfinite", () => {
  test("blooio-queue-drain-limit-nonfinite", async () => {
    const limits: unknown[] = []; const sql = Object.assign((strings: TemplateStringsArray, ...values: unknown[]) => { const text = strings.join("?"); if (text.includes("limit")) limits.push(values[values.length - 1]); return Promise.resolve([]); }, { array: (v: unknown) => v, reserve: async () => Object.assign(async () => [], { release: () => {} }) }); const q = new OutboundQueue({ sql, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "ntwrk", checks: { live: () => true }, recipientWindowKey: () => "k", drainBatchLimit: Number.NaN } as never); await q.drain(); expect(limits).toContain(200); expect(limits).not.toContain(Number.NaN);
    const limits2: unknown[] = []; const sql2 = Object.assign((strings: TemplateStringsArray, ...values: unknown[]) => { const text = strings.join("?"); if (text.includes("limit")) limits2.push(values[values.length - 1]); return Promise.resolve([]); }, { array: (v: unknown) => v, reserve: async () => Object.assign(async () => [], { release: () => {} }) }); const q2 = new OutboundQueue({ sql: sql2, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "ntwrk", checks: { live: () => true }, recipientWindowKey: () => "k", drainBatchLimit: 5 } as never); await q2.drain(); expect(limits2).toContain(5);
  });
});
