import { describe, expect, test } from "vitest";
import { BlooioApiError, BlooioClient } from "../src/blooio/client.ts";

describe("bloo-list-channels-nonarray", () => {
  test("bloo-list-channels-nonarray", async () => {
    const bad = new BlooioClient({ apiKey: "k", fetch: async () => new Response(JSON.stringify({ data: {} }), { status: 200 }) }); await expect(bad.listChannels()).rejects.toBeInstanceOf(BlooioApiError); await expect(bad.listWebhooks()).rejects.toBeInstanceOf(BlooioApiError);
    const ok = new BlooioClient({ apiKey: "k", fetch: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }) }); await expect(ok.listChannels()).resolves.toEqual({ data: [] }); await expect(ok.listWebhooks()).resolves.toEqual({ data: [] });
  });
});
