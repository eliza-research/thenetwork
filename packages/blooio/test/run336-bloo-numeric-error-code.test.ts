import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("bloo-numeric-error-code", () => {
  test("bloo-numeric-error-code", async () => {
    const client = new BlooioClient({ apiKey: "k", baseUrl: "https://api.example/v4", fetch: async () => Response.json({ error: { code: 123, message: "no" } }, { status: 400 }) });
    await expect(client.send({ to: "+15551234567", text: "hi", idempotencyKey: "k1" })).rejects.toMatchObject({ code: "123", status: 400 });
  });
});
