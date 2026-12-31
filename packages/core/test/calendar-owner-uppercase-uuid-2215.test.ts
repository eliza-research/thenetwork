import { describe, expect, test } from "vitest";
import { calendarOwnerRequest } from "../src/svc/calendar-scheduling.ts";

const request = (id: string) => ({
  app: "ntwrk", e164: "+12125550102", organizationId: id, userId: id, connectionId: id,
  purpose: "network-scheduling-free-busy-v1", nonce: id,
});

describe("calendarOwnerRequest upper-case UUIDs", () => {
  test("an upper-case UUID is accepted and read in its canonical lower-case form", () => {
    const upper = "123E4567-E89B-42D3-A456-426614174000";
    const parsed = calendarOwnerRequest(request(upper));
    expect(parsed?.organizationId).toBe(upper.toLowerCase());
    expect(parsed?.userId).toBe(upper.toLowerCase());
    expect(parsed?.connectionId).toBe(upper.toLowerCase());
    expect(parsed?.nonce).toBe(upper.toLowerCase());
  });

  test("lower-case UUIDs still pass and non-UUIDs still fail", () => {
    const lower = "123e4567-e89b-42d3-a456-426614174000";
    expect(calendarOwnerRequest(request(lower))?.organizationId).toBe(lower);
    expect(calendarOwnerRequest(request("not-a-uuid"))).toBeUndefined();
  });
});
