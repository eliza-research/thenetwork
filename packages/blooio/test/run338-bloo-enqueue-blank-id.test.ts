import { describe, expect, test } from "vitest";
import { OutboundQueue } from "../src/outbound-queue.ts";

describe("bloo-enqueue-blank-id", () => {
  test("bloo-enqueue-blank-id", async () => {
    const mkQ = () => new OutboundQueue({ sql: {}, clock: { now: () => 0 }, provider: {}, line: "+12125550101", app: "ntwrk", checks: {}, recipientWindowKey: () => "k" } as never);
    await expect(mkQ().enqueue({} as never, [{ id: "  ", to: "+12125550102", kind: "reply", text: "hi" } as never])).rejects.toThrow("outbound id");
    await expect(mkQ().enqueue({} as never, [{ id: "m\n1", to: "+12125550102", kind: "reply", text: "hi" } as never])).rejects.toThrow("outbound id");
    const rows: unknown[] = []; const tx = Object.assign((strings: TemplateStringsArray, ...values: unknown[]) => { rows.push(values); return Promise.resolve([{ id: "m2" }]); }, { array: (v: unknown) => v }); await mkQ().enqueue(tx as never, [{ id: "m2", to: "+12125550102", kind: "reply", text: "hi" } as never]); expect(rows.length).toBeGreaterThan(0);
  });
});
