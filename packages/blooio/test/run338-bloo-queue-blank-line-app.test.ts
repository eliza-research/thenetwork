import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("bloo-queue-blank-line-app", () => {
  test("bloo-queue-blank-line-app", () => {
    const base = { sql: {}, clock: { now: () => 0 }, provider: {}, checks: {}, recipientWindowKey: () => "k" };
    expect(() => new OutboundQueue({ ...base, line: "  ", app: "ntwrk" } as never)).toThrow("line and an app");
    expect(() => new OutboundQueue({ ...base, line: "+12125550101", app: " " } as never)).toThrow("line and an app");
    expect(new OutboundQueue({ ...base, line: "+12125550101", app: " ntwrk " } as never).app).toBe("ntwrk");
  });
});
