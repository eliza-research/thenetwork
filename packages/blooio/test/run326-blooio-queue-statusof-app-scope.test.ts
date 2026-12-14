import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("blooio-queue-statusof-app-scope", () => {
  test("blooio-queue-statusof-app-scope", async () => {
    let seen = ""; const sql = (strings: TemplateStringsArray, ...values: unknown[]) => { seen = strings.join("?") + JSON.stringify(values); return Promise.resolve([]); }; const q = new OutboundQueue({ sql, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "ntwrk", checks: {}, recipientWindowKey: () => "k" } as never); expect(await q.statusOf("row-1")).toBeUndefined(); expect(seen).toContain("app_id"); expect(seen).toContain("ntwrk");
    const sql2 = () => Promise.resolve([{ status: "sent" }]); const q2 = new OutboundQueue({ sql: sql2, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "ntwrk", checks: {}, recipientWindowKey: () => "k" } as never); expect(await q2.statusOf("row-1")).toBe("sent");
  });
});
