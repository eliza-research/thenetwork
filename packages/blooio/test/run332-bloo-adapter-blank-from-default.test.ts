import { describe, expect, test } from "vitest";
import { BlooioAdapter } from "../src/adapters/blooio-adapter.ts";

describe("bloo-adapter-blank-from-default", () => {
  test("bloo-adapter-blank-from-default", async () => {
    const seen: unknown[] = []; const client = { send: async (r: unknown) => { seen.push(r); return { providerMessageId: "m1", status: "queued" }; } }; const adapter = new BlooioAdapter(client as never, "+18087881821"); await adapter.send({ to: "+12125550101", text: "hi", from: "  ", idempotencyKey: "k1" }); expect((seen[0] as { from?: string }).from).toBe("+18087881821");
    await adapter.send({ to: "+12125550101", text: "hi", from: " +12125550199 ", idempotencyKey: "k2" }); expect((seen[1] as { from?: string }).from).toBe("+12125550199");
  });
});
