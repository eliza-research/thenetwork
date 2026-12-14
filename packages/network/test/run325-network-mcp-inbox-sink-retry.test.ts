import { describe, expect, test } from "vitest";
import { McpInboxAdapter } from "../src/transport/adapters.ts";

describe("network-mcp-inbox-sink-retry", () => {
  test("network-mcp-inbox-sink-retry", async () => {
    let calls = 0; const adapter = new McpInboxAdapter({ sink: { deliver: () => { calls++; if (calls === 1) throw new Error("sink down"); } } }); const req = { message: { idempotencyKey: "k1", personId: "p1", brand: "ntwrk", recipient: "+15551234567", text: "hello there" }, senderPool: {}, atMs: 1000 } as never; await expect(adapter.send(req)).rejects.toThrow(); await expect(adapter.send(req)).resolves.toMatchObject({ ok: true }); expect(calls).toBe(2); expect(adapter.delivered.length).toBe(1);
    await adapter.send(req); expect(calls).toBe(2);
  });
});
