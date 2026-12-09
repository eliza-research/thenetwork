import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("stripe idempotency parameter comparison", () => {
  let mock: MockServicesServer;
  const startMs = Date.UTC(2026, 10, 1, 14, 0, 0);

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, clock: new SimClock(startMs), seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seed: 42, startMs }),
    });
  });

  async function postAccount(form: string, key: string) {
    const res = await fetch(`${mock.url}/ops/stripe/v1/accounts`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "idempotency-key": key,
      },
      body: form,
    });
    return { status: res.status, replayed: res.headers.get("idempotent-replayed"), json: (await res.json()) as Record<string, any> };
  }

  it("replays the same parameters sent in a different order", async () => {
    const first = await postAccount("type=express&country=US&email=host%40ntwrk.test", "key-order-1");
    expect(first.status).toBe(200);

    const reordered = await postAccount("email=host%40ntwrk.test&country=US&type=express", "key-order-1");
    expect(reordered.status).toBe(200);
    expect(reordered.replayed).toBe("true");
    expect(reordered.json.id).toBe(first.json.id);

    const different = await postAccount("type=express&country=CA&email=host%40ntwrk.test", "key-order-1");
    expect(different.status).toBe(400);
    expect(different.json.error.code).toBe("idempotency_key_in_use");
  });
});
