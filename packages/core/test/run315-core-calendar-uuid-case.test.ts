import { describe, expect, test } from "vitest";
import { calendarOwnerRequest } from "../src/svc/calendar-scheduling.ts";

describe("core-calendar-uuid-case", () => {
  test("core-calendar-uuid-case", () => {
    const id = "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA";
    expect(calendarOwnerRequest({ app: "ntwrk", e164: "+12125550147", organizationId: id, userId: id, connectionId: id, purpose: "network-scheduling-free-busy-v1", nonce: id })).toBeDefined();
  });
});
