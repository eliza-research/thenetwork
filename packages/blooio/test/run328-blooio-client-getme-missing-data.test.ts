import { describe, expect, test } from "vitest";
import { BlooioApiError, BlooioClient } from "../src/blooio/client.ts";

describe("blooio-client-getme-missing-data", () => {
  test("blooio-client-getme-missing-data", async () => {
    const client = new BlooioClient({ apiKey: "k", fetch: async () => new Response(JSON.stringify({})) }); await expect(client.getMe()).rejects.toBeInstanceOf(BlooioApiError);
    const client2 = new BlooioClient({ apiKey: "k", fetch: async () => new Response(JSON.stringify({ data: { valid: true } })) }); await expect(client2.getMe()).resolves.toEqual({ valid: true });
  });
});
