import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("bloo-send-media-nonarray", () => {
  test("bloo-send-media-nonarray", async () => {
    let called = false;
    const client = new BlooioClient({ apiKey: "k", fetch: async () => { called = true; return new Response("{}", { status: 200 }); } } as never);
    await expect(client.send({ to: "+15551234567", text: "hi", mediaUrls: "https://media.blooio.com/a.jpg", idempotencyKey: "k1" } as never)).rejects.toThrow("mediaUrls must be an array");
    expect(called).toBe(false);
  });
});
