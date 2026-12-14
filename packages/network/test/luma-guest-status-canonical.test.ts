import { describe, expect, it } from "vitest";
import { readLumaGuest } from "../service/luma-guest.ts";

describe("readLumaGuest status canonicalisation", () => {
  it("Approved and pending-approval are read as their statuses", async () => {
    for (const [raw, want] of [["Approved", "approved"], ["pending-approval", "pending_approval"], [" WAITLIST ", "waitlist"]] as const) {
      const res = await readLumaGuest({
        eventId: "evt_1", guestId: "gst_1", apiKey: "k", nowMs: Date.UTC(2026, 0, 1),
        fetchImpl: async () => Response.json({ guest: { id: "gst_1", approval_status: raw, phone_number: "+12125550142", user_first_name: "Maya", registration_answers: [] } }),
      });
      expect(res.kind).toBe("guest");
      if (res.kind === "guest") expect(res.status).toBe(want);
    }
  });

  it("null or blank approval_status falls back to status", async () => {
    for (const [approval, status, want] of [[null, "Approved", "approved"], ["", "pending-approval", "pending_approval"], ["  ", " WAITLIST ", "waitlist"]] as const) {
      const res = await readLumaGuest({
        eventId: "evt_1", guestId: "gst_1", apiKey: "k", nowMs: Date.UTC(2026, 0, 1),
        fetchImpl: async () => Response.json({ guest: { id: "gst_1", approval_status: approval, status, phone_number: "+12125550142", user_first_name: "Maya", registration_answers: [] } }),
      });
      expect(res.kind).toBe("guest");
      if (res.kind === "guest") expect(res.status).toBe(want);
    }
  });
});
