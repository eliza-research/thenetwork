import { describe, expect, test } from "vitest";
import { normalizeLumaWebhookEvent } from "../src/externalEvents.ts";
const statusOf = (approval_status: string) => {
  const ev = normalizeLumaWebhookEvent({ type: "guest.registered", data: { id: "g1", event_api_id: "e1", approval_status, registration_answers: [] } });
  return ev.kind === "rsvp" ? ev.status : ev.kind;
};
describe("normalizeLumaWebhookEvent approval status variants", () => {
  test("waitlisted/cancelled/padded statuses map like the canonical forms", () => {
    expect(statusOf("approved")).toBe("approved");
    expect(statusOf(" Approved ")).toBe("approved");
    expect(statusOf("waitlisted")).toBe("waitlist");
    expect(statusOf("cancelled")).toBe("declined");
    expect(statusOf("canceled")).toBe("declined");
  });
  test("control: unknown status stays pending", () => {
    expect(statusOf("invited")).toBe("pending_approval");
  });
});
