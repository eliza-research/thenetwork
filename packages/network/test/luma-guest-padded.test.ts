import { describe, expect, test } from "vitest";
import { readLumaGuest } from "../service/luma-guest.ts";

describe("readLumaGuest padded inputs", () => {
  test("padded event/guest ids and api key are used trimmed", async () => {
    let seenUrl = "";
    let seenKey = "";
    const fetchImpl = (async (url: string, init: { headers: Record<string, string> }) => {
      seenUrl = String(url);
      seenKey = init.headers["x-luma-api-key"] ?? "";
      return new Response(JSON.stringify({
        guest: { id: "gst_1", approval_status: "approved", phone_number: null, registration_answers: [], user_name: "Ada" },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const result = await readLumaGuest({
      eventId: " evt_1 ", guestId: " gst_1 ", apiKey: " secret ", nowMs: Date.UTC(2026, 11, 16), fetchImpl, env: {},
    });
    expect(result.kind).toBe("guest");
    expect(seenUrl).toContain("event_id=evt_1");
    expect(seenUrl).toContain("id=gst_1");
    expect(seenKey).toBe("secret");
  });
});
