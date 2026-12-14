import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("bloo-receipt-transport-field", () => {
  test("bloo-receipt-transport-field", async () => {
    const client = new BlooioClient({ apiKey: "k", fetch: (async () => Response.json({ data: { id: "m1", status: "sent", transport: "sms" } })) as never });
    expect((await client.send({ to: "+12125550101", text: "hi", idempotencyKey: "k1" })).transport).toBe("sms");
    const client2 = new BlooioClient({ apiKey: "k", fetch: (async () => Response.json({ data: { id: "m2", status: "sent", protocol: "imessage", transport: "sms" } })) as never }); expect((await client2.send({ to: "+12125550101", text: "hi", idempotencyKey: "k2" })).transport).toBe("imessage");
  });
});
