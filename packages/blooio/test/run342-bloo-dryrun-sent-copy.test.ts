import { describe, expect, test } from "vitest";
import { DryRunAdapter } from "../src/adapters/blooio-adapter.ts";

describe("bloo-dryrun-sent-copy", () => {
  test("bloo-dryrun-sent-copy", async () => {
    const dry = new DryRunAdapter({ kind: "sim", send: async () => ({ providerMessageId: "x", status: "queued" }) } as never, () => {});
    await dry.send({ to: "+12125550101", text: "hi", idempotencyKey: "k1" } as never);
    dry.sent.push({ to: "+12125550102", text: "fake", idempotencyKey: "k2" } as never);
    expect(dry.sent).toHaveLength(1);
    expect(dry.sent[0]?.text).toBe("hi");
    const req = { to: "+12125550103", text: "yo", idempotencyKey: "k3" } as never;
    await dry.send(req);
    (req as { text: string }).text = "mutated";
    dry.sent[1]!.text = "fake";
    expect(dry.sent[1]?.text).toBe("yo");
  });
});
