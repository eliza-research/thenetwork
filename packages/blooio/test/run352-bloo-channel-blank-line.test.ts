import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("bloo-channel-blank-line", () => {
  test("bloo-channel-blank-line", async () => {
    let calls = 0;
    const client = new BlooioClient({ apiKey: "k", fetch: (async () => { calls++; return new Response("{}"); }) as never });
    await expect(client.getChannelCapabilities("   ")).rejects.toThrow("channel line");
    await expect(client.getChannelSettings("")).rejects.toThrow("channel line");
    expect(calls).toBe(0);
  });
});
