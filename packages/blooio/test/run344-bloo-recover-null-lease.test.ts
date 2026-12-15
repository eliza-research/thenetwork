import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("bloo-recover-null-lease", () => {
  test("bloo-recover-null-lease", async () => {
    const queries: string[] = [];
    const sql: any = async (strings: string[]) => { queries.push(strings.join(" ")); return []; };
    const queue = new OutboundQueue({ sql, clock: { now: () => 0 }, provider: {}, checks: {}, recipientWindowKey: () => "k", line: "+15550000000", app: "app" } as never);
    expect(await queue.recover()).toBe(0);
    expect(queries[0]).toContain("lease_until is null");
  });
});
