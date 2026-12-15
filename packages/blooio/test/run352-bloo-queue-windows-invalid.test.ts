import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("bloo-queue-windows-invalid", () => {
  test("bloo-queue-windows-invalid", () => {
    const mkQ = (extra: Record<string, unknown> = {}) => new OutboundQueue({ sql: {}, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "ntwrk", checks: {}, recipientWindowKey: () => "k", ...extra } as never);
    expect(() => mkQ({ replyWindowMs: -1 })).toThrow("replyWindowMs");
    expect(() => mkQ({ threadWindowMs: Number.NaN })).toThrow("threadWindowMs");
    expect(mkQ({ replyWindowMs: 3600000 }).app).toBe("ntwrk");
  });
});
