import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("blooio-send-blank-content", () => {
  test("blooio-send-blank-content", () => {
    const client = new BlooioClient({ apiKey: "k", fetch: (async () => { throw new Error("must not fetch"); }) as never });
    await expect(client.send({ to: "+15551234567", text: "   ", mediaUrls: ["", "  "], idempotencyKey: "k1" })).rejects.toMatchObject({ failure: "invalid" });
    await expect(client.send({ to: "+15551234567", text: "", mediaUrls: [" https://example.test/a.jpg "], idempotencyKey: "k2" })).rejects.toThrow();
  });
});
