import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("bloo-queue-thread-size-invalid", () => {
  test("bloo-queue-thread-size-invalid", () => {
    const mkQ = (extra: Record<string, unknown> = {}) => new OutboundQueue({ sql: {}, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "ntwrk", checks: {}, recipientWindowKey: () => "k", ...extra } as never);
    expect(() => mkQ({ threadSize: -1 })).toThrow("threadSize");
    expect(() => mkQ({ threadSize: 2.5 })).toThrow("threadSize");
    expect(mkQ({ threadSize: 4 }).app).toBe("ntwrk");
  });
});
