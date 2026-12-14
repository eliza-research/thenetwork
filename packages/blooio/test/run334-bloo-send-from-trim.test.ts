import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("bloo-send-from-trim", () => {
  test("bloo-send-from-trim", async () => {
    const bodies: string[] = []; const client = new BlooioClient({ apiKey: "k", fetch: (async (_url: string, init?: RequestInit) => { bodies.push(String(init?.body)); return Response.json({ data: { id: "m1", status: "sent" } }); }) as never });
    await client.send({ to: "+12125550101", from: "  +18087881821  ", text: "hi", idempotencyKey: "k1" }); expect(JSON.parse(bodies[0]!).from).toBe("+18087881821");
    await client.send({ to: "+12125550101", from: "   ", text: "hi", idempotencyKey: "k2" }); expect(JSON.parse(bodies[1]!).from).toBeUndefined();
  });
});
