import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("bloo-apply-status-case", () => {
  test("bloo-apply-status-case", async () => {
    const row = { id: "row1", app_id: "app", member_id: "m1", line: "+15550000000", to_address: "+15551111111", kind: "reply", body: "hi", media_urls: [], opportunity_id: null, time_zone: "UTC", status: "sending", attempts: 0, created_at: new Date(0), in_doubt: false, person_cap: false, new_conversation: false, reengagement: false, quiet_held: false };
    const tx: any = async (strings: string[]) => strings.join(" ").includes("select") ? [{ address: "+15551111111", memberId: "m1", sentAt: null, line: "+15550000000" }] : [{ id: "row1" }];
    const sql: any = async () => [row]; sql.begin = async (fn: any) => fn(tx);
    const queue = new OutboundQueue({ sql, clock: { now: () => 1000 }, provider: {}, checks: {}, recipientWindowKey: () => "k", line: "+15550000000", app: "app" } as never);
    expect(await queue.applyStatus({ providerMessageId: "p1", status: " Delivered " as never })).toEqual({ id: "row1", app: "app", memberId: "m1", status: "delivered" });
  });
});
