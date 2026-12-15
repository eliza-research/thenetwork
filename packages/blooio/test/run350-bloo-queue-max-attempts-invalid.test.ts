import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("bloo-queue-max-attempts-invalid", () => {
  test("bloo-queue-max-attempts-invalid", () => {
    const mkQ = (extra: Record<string, unknown> = {}) => new OutboundQueue({ sql: {}, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "ntwrk", checks: {}, recipientWindowKey: () => "k", ...extra } as never);
    expect(() => mkQ({ maxAttempts: 0 })).toThrow("maxAttempts");
    expect(() => mkQ({ maxAttempts: Number.NaN })).toThrow("maxAttempts");
    expect(mkQ({ maxAttempts: 6 }).app).toBe("ntwrk");
  });
});
