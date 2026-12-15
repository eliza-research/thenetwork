import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("bloo-client-duplicate-attachments", () => {
  test("bloo-client-duplicate-attachments", async () => {
    let sent: any; const client = new BlooioClient({ apiKey: "k", baseUrl: "https://api.example/v4", fetch: async (_url: string, init: any) => { sent = JSON.parse(init.body); return Response.json({ id: "m1", status: "sent" }); } });
    await client.send({ to: "+15551234567", text: "hi", mediaUrls: ["https://cdn.example/a.jpg", " https://cdn.example/a.jpg ", "https://cdn.example/b.jpg"], idempotencyKey: "k1" });
    expect(sent.attachments).toEqual(["https://cdn.example/a.jpg", "https://cdn.example/b.jpg"]); await expect(client.send({ to: "+15551234567", mediaUrls: [" "], idempotencyKey: "k2" })).rejects.toThrow(/text or mediaUrls required/);
  });
});
