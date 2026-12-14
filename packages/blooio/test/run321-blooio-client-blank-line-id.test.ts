import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("blooio-client-blank-line-id", () => {
  test("blooio-client-blank-line-id", () => {
    const seen: string[] = [];
    const client = new BlooioClient({ apiKey: "k", fetch: async (url: string) => { seen.push(url); return new Response(JSON.stringify({ data: {} }), { status: 200 }); } });
    await expect(client.getChannelCapabilities("  ")).rejects.toThrow();
    await client.getChannelCapabilities(" +12125550101 ");
    expect(seen).toEqual(["https://api.blooio.com/v4/channels/%2B12125550101/capabilities"]);
  });
});
