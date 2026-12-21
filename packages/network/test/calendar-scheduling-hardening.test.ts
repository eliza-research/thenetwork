import { describe, expect, test } from "vitest";
import { calendarSchedulingBridgeFromEnv } from "../service/calendar-scheduling.ts";

const VALID_KEY = "k".repeat(32);

describe("calendarSchedulingBridgeFromEnv hardening", () => {
  test("rejects whitespace-only 32+ char secrets and malformed Cloud origins with domain error", () => {
    expect(() =>
      calendarSchedulingBridgeFromEnv(
        {
          NETWORK_CALENDAR_FREE_BUSY_SECRET: " ".repeat(40),
          NETWORK_CLOUD_DELIVERY_ORIGIN: "https://cloud.example.com",
        },
        () => 1_700_000_000_000,
      ),
    ).toThrow(/Calendar scheduling needs its own service key/);

    expect(() =>
      calendarSchedulingBridgeFromEnv(
        {
          NETWORK_CALENDAR_FREE_BUSY_SECRET: VALID_KEY,
          NETWORK_CLOUD_DELIVERY_ORIGIN: "not a url",
        },
        () => 1_700_000_000_000,
      ),
    ).toThrow(/Calendar scheduling needs its own service key/);
  });

  test("ownerProof returns 400 on malformed request URL or invalid UTF-8 body instead of throwing or returning 503", async () => {
    const bridge = calendarSchedulingBridgeFromEnv(
      {
        NETWORK_CALENDAR_FREE_BUSY_SECRET: VALID_KEY,
        NETWORK_CLOUD_DELIVERY_ORIGIN: "https://cloud.example.com",
      },
      () => 1_700_000_000_000,
    )!;

    const badUrlReq = { method: "POST", url: "relative/no-scheme" } as unknown as Request;
    const resBadUrl = await bridge.ownerProof(badUrlReq, async () => undefined);
    expect(resBadUrl.status).toBe(400);

    const invalidUtf8 = new Uint8Array([0xff, 0xfe, 0xfd]);
    const badUtf8Req = new Request("https://network.example.com/api/internal/network/calendar-owner", {
      method: "POST",
      body: invalidUtf8,
    });
    const resBadUtf8 = await bridge.ownerProof(badUtf8Req, async () => undefined);
    expect(resBadUtf8.status).toBe(400);
  });

  test("load returns undefined when coverage end would overflow safe integer range", async () => {
    let fetchCalled = false;
    const bridge = calendarSchedulingBridgeFromEnv(
      {
        NETWORK_CALENDAR_FREE_BUSY_SECRET: VALID_KEY,
        NETWORK_CLOUD_DELIVERY_ORIGIN: "https://cloud.example.com",
      },
      () => Number.MAX_SAFE_INTEGER,
      async () => {
        fetchCalled = true;
        return new Response("ok");
      },
    )!;

    const out = await bridge.load({
      app: "love",
      personId: "11111111-1111-4111-8111-111111111111",
      memberId: "m-1",
    });
    expect(out).toBeUndefined();
    expect(fetchCalled).toBe(false);
  });
});
