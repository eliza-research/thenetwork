import { describe, expect, test } from "vitest";
import { DryRunAdapter } from "../src/adapters/blooio-adapter.ts";

describe("blooio-adapter-dryrun-copy", () => {
  test("blooio-adapter-dryrun-copy", () => {
    const dry = new DryRunAdapter({ kind: "sim", send: async () => ({ providerMessageId: "x", status: "queued" }) } as never, () => {});
    const req = { to: "+12125550101", text: "hi", idempotencyKey: "k1", mediaUrls: ["https://example.com/a.jpg"] };
    await dry.send(req as never); req.text = "changed"; req.mediaUrls.push("https://example.com/b.jpg");
    expect(dry.sent[0]?.text).toBe("hi");
    expect(dry.sent[0]?.mediaUrls).toHaveLength(1);
  });
});
