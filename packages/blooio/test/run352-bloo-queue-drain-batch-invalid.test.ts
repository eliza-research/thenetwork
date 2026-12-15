import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("bloo-queue-drain-batch-invalid", () => {
  test("bloo-queue-drain-batch-invalid", () => {
    const mkQ = (extra: Record<string, unknown> = {}) => new OutboundQueue({ sql: {}, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "ntwrk", checks: {}, recipientWindowKey: () => "k", ...extra } as never);
    expect(() => mkQ({ drainBatchLimit: 0 })).toThrow("drainBatchLimit");
    expect(() => mkQ({ drainBatchLimit: 2.5 })).toThrow("drainBatchLimit");
    expect(mkQ({ drainBatchLimit: 50 }).app).toBe("ntwrk");
  });
});
