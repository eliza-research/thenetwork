import { describe, expect, test } from "vitest";
import { normalizeLumaWebhookEvent } from "../src/externalEvents.ts";

function firstName(userName: string): string | undefined {
  const event = normalizeLumaWebhookEvent({
    type: "guest.registered",
    data: { id: "guest_1", event_api_id: "evt_1", user_name: userName, approval_status: "approved" },
  });
  return event.kind === "rsvp" ? event.firstName : undefined;
}

describe("extractFirstName honorifics", () => {
  test("an honorific is not read as the guest's first name", () => {
    expect(firstName("Dr. Jane Smith")).toBe("Jane");
    expect(firstName("Mr John Smith")).toBe("John");
    expect(firstName("Prof. Dr. Jane Smith")).toBe("Jane");
    expect(firstName("Ms. Jane Smith")).toBe("Jane");
  });

  test("plain names are unchanged", () => {
    expect(firstName("Jane Smith")).toBe("Jane");
    expect(firstName("Jane")).toBe("Jane");
    expect(firstName("")).toBe("");
  });
});
