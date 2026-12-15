import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("bloo-error-array-envelope", () => {
  test("bloo-error-array-envelope", async () => {
    const client = new BlooioClient({ apiKey: "k", fetch: async () => new Response(JSON.stringify({ error: [], code: "bad_recipient", message: "no such number" }), { status: 400 }) } as never);
    await expect(client.send({ to: "+15551234567", text: "hi", idempotencyKey: "k1" })).rejects.toMatchObject({ code: "bad_recipient" });
  });
});
