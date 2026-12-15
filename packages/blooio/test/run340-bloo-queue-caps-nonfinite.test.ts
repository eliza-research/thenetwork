import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("bloo-queue-caps-nonfinite", () => {
  test("bloo-queue-caps-nonfinite", () => {
    const mkQ = (extra: Record<string, unknown> = {}) => new OutboundQueue({ sql: {}, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "ntwrk", checks: {}, recipientWindowKey: () => "k", ...extra } as never);
    expect(() => mkQ({ maxUnanswered: NaN })).toThrow("maxUnanswered");
    expect(() => mkQ({ perLinePerDay: Infinity })).toThrow("perLinePerDay");
    expect(mkQ({ maxUnanswered: 3 }).app).toBe("ntwrk");
  });
});
