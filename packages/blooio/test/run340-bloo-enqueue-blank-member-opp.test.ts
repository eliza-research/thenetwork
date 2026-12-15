import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("bloo-enqueue-blank-member-opp", () => {
  test("bloo-enqueue-blank-member-opp", async () => {
    const mkQ = (extra: Record<string, unknown> = {}) => new OutboundQueue({ sql: {}, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "ntwrk", checks: {}, recipientWindowKey: () => "k", ...extra } as never);
    await expect(mkQ().enqueue({} as never, [{ id: "m1", memberId: "  ", to: "+12125550102", kind: "reply", text: "hi" } as never])).rejects.toThrow("must not be blank");
    await expect(mkQ().enqueue({} as never, [{ id: "m1", oppId: "", to: "+12125550102", kind: "reply", text: "hi" } as never])).rejects.toThrow("must not be blank");
    const rows: unknown[] = []; const tx = Object.assign((strings: TemplateStringsArray, ...values: unknown[]) => { rows.push(values); return Promise.resolve([{ id: "m2" }]); }, { array: (v: unknown) => v }); await mkQ().enqueue(tx as never, [{ id: "m2", memberId: "mem1", to: "+12125550102", kind: "reply", text: "hi" } as never]); expect(rows.length).toBeGreaterThan(0);
  });
});
