import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("bloo-queue-ttl-invalid", () => {
  test("bloo-queue-ttl-invalid", () => {
    const mkQ = (extra: Record<string, unknown> = {}) => new OutboundQueue({ sql: {}, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "ntwrk", checks: {}, recipientWindowKey: () => "k", ...extra } as never);
    expect(() => mkQ({ ttlMs: 0 })).toThrow("ttlMs");
    expect(() => mkQ({ unknownTtlMs: Number.POSITIVE_INFINITY })).toThrow("unknownTtlMs");
    expect(mkQ({ ttlMs: 86400000 }).app).toBe("ntwrk");
  });
  test("run351 follow-up", () => {
    for (const k of ["ttlMs", "ttlProactiveMs", "unknownTtlMs", "collectedUnknownTtlMs"]) {
      for (const v of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(() => mkQ({ [k]: v })).toThrow(k);
      }
      expect(mkQ({ [k]: 1000 }).app).toBe("ntwrk");
    }
  });
});
