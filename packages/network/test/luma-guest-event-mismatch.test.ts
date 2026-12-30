import { describe, expect, it } from "vitest";
import { readLumaGuest } from "../service/luma-guest.ts";

const guest = (eventId: string) => ({
  guest: {
    id: "gst_456",
    event_id: eventId,
    approval_status: "approved",
    phone_number: "+12125550142",
    user_first_name: "Maya",
    registration_answers: [
      { question_id: "adult_18_plus", question_type: "text", value: "Yes" },
    ],
  },
});

describe("readLumaGuest event binding", () => {
  it("does not bind a guest record naming a different event to the requested event", async () => {
    const result = await readLumaGuest({
      eventId: "evt_123",
      guestId: "gst_456",
      apiKey: "luma_key_1",
      nowMs: Date.UTC(2026, 10, 18, 19, 0, 0),
      fetchImpl: async () => Response.json(guest("evt_other")),
    });
    expect(result).toEqual({ kind: "unavailable" });
  });

  it("still reads the guest when the record names the requested event", async () => {
    const result = await readLumaGuest({
      eventId: "evt_123",
      guestId: "gst_456",
      apiKey: "luma_key_1",
      nowMs: Date.UTC(2026, 10, 18, 19, 0, 0),
      fetchImpl: async () => Response.json(guest("evt_123")),
    });
    expect(result.kind).toBe("guest");
  });
});
