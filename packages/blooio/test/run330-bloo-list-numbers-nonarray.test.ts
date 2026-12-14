import { describe, expect, test } from "vitest";
import { BlooioApiError, BlooioClient } from "../src/blooio/client.ts";

describe("bloo-list-numbers-nonarray", () => {
  test("bloo-list-numbers-nonarray", async () => {
    const bad = new BlooioClient({ apiKey: "k", fetch: async () => new Response(JSON.stringify({ data: {} }), { status: 200, headers: { "content-type": "application/json" } }) }); await expect(bad.listNumbers()).rejects.toBeInstanceOf(BlooioApiError);
    const ok = new BlooioClient({ apiKey: "k", fetch: async () => new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } }) }); await expect(ok.listNumbers()).resolves.toEqual([]);
  });
});
