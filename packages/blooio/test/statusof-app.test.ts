import { describe, expect, it } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";
describe("OutboundQueue.statusOf", () => {
  it("scopes the lookup to this queue's app", async () => {
    let text = "";
    const sql = (strings: TemplateStringsArray) => { text = strings.join("?"); return Promise.resolve([{ status: "sent" }]); };
    const q = new OutboundQueue({ sql, clock: { now: () => 0 }, provider: {}, line: "+14155550100", app: "friends", checks: { live: () => true }, recipientWindowKey: () => "k" } as never);
    await expect(q.statusOf("m1")).resolves.toBe("sent");
    expect(text).toContain("app_id");
  });
});
