import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("bloo-channel-settings-blank-line", () => {
  test("bloo-channel-settings-blank-line", async () => {
    const seen: string[] = []; const client = new BlooioClient({ apiKey: "k", fetch: async (url: string) => { seen.push(url); return new Response(JSON.stringify({ data: {} }), { status: 200 }); } }); await expect(client.getChannelSettings("  ")).rejects.toThrow();
    await client.getChannelSettings(" +12125550101 "); expect(seen).toEqual(["https://api.blooio.com/v4/channels/%2B12125550101/settings"]);
  });
});
