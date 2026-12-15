import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("bloo-getme-array-data", () => {
  test("bloo-getme-array-data", async () => {
    const bad = new BlooioClient({ apiKey: "k", fetch: (async () => new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } })) as never });
    await expect(bad.getMe()).rejects.toThrow("no data object");
    const good = new BlooioClient({ apiKey: "k", fetch: (async () => new Response(JSON.stringify({ data: { valid: true } }), { status: 200, headers: { "content-type": "application/json" } })) as never });
    await expect(good.getMe()).resolves.toMatchObject({ valid: true });
    const nul = new BlooioClient({ apiKey: "k", fetch: (async () => new Response("null", { status: 200, headers: { "content-type": "application/json" } })) as never });
    await expect(nul.getMe()).rejects.toThrow("no data object");
  });
});
