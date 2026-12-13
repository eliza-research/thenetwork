import { describe, expect, test } from "vitest";
import { normalizeLumaWebhookEvent } from "../src/externalEvents.ts";
describe("normalizeLumaWebhookEvent occurredAt fallback", () => {
  test("blank created_at falls back, padded created_at trims", () => {
    const guest = normalizeLumaWebhookEvent({ type: "guest.registered", created_at: "  ", data: { id: "g1", event_api_id: "e1", approval_status: "approved", updated_at: "2026-11-20T00:00:00Z" } }, "2026-11-19T00:00:00Z");
    expect(guest).toMatchObject({ kind: "rsvp", occurredAtIso: "2026-11-20T00:00:00Z" });
    const padded = normalizeLumaWebhookEvent({ type: "event.canceled", created_at: " 2026-11-21T00:00:00Z ", data: { id: "e1" } });
    expect(padded).toMatchObject({ kind: "cancellation", occurredAtIso: "2026-11-21T00:00:00Z" });
  });
});
