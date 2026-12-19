import { describe, expect, test } from "vitest";
import { DryRunAdapter } from "../src/adapters/blooio-adapter.ts";

describe("DryRunAdapter log isolation", () => {
  test("a throwing log sink does not fail a recorded dry-run send", async () => {
    const inner = { kind: "blooio", async send() { throw new Error("must not send"); } };
    const adapter = new DryRunAdapter(inner as never, () => { throw new Error("log boom"); });
    const receipt = await adapter.send({ to: "+12125550101", text: "hello", idempotencyKey: "k1" });
    expect(receipt.status).toBe("queued");
    expect(adapter.sent).toHaveLength(1);
  });
});
