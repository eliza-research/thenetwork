import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("bloo-queue-lease-invalid", () => {
  test("bloo-queue-lease-invalid", () => {
    const mkQ = (extra: Record<string, unknown> = {}) => new OutboundQueue({ sql: {}, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "ntwrk", checks: {}, recipientWindowKey: () => "k", ...extra } as never);
    expect(() => mkQ({ leaseMs: 0 })).toThrow("leaseMs");
    expect(() => mkQ({ leaseMs: NaN })).toThrow("leaseMs");
    expect(mkQ({ leaseMs: 60000 }).app).toBe("ntwrk");
  });
});
