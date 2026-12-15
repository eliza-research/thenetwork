import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("bloo-backoff-invalid", () => {
  test("bloo-backoff-invalid", () => {
    const mk = (baseBackoffMs: number) => new OutboundQueue({ sql: {}, clock: { now: () => 0 }, provider: {}, checks: {}, recipientWindowKey: () => "k", line: "+15550000000", app: "app", baseBackoffMs } as never) as any;
    expect(mk(Number.NaN).backoff(1)).toBe(30000);
    expect(mk(-5).backoff(2)).toBe(60000);
    expect(mk(1000).backoff(Number.NaN)).toBe(1000);
    expect(mk(1000).backoff(3)).toBe(4000);
  });
});
