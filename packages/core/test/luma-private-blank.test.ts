import { describe, expect, test } from "vitest";
import { buildLumaEventPayload } from "../src/externalEvents.ts";
describe("buildLumaEventPayload private details", () => {
  test("blank private details omit the guests-only fields", () => {
    const base = { name: "Games", startIso: "2026-12-05T19:00:00-05:00", endIso: "2026-12-05T21:00:00-05:00", timezone: "America/New_York", description: "Casual games.", location: { type: "manual" as const, address: "801 Broadway" } };
    const blank = buildLumaEventPayload({ ...base, privateArrivalDetails: "  " }) as Record<string, unknown>;
    expect(blank.location_visibility).toBeUndefined();
    expect(blank.confirmation_email_md).toBeUndefined();
    const real = buildLumaEventPayload({ ...base, privateArrivalDetails: " Back table. " }) as Record<string, unknown>;
    expect(real.location_visibility).toBe("guests-only");
    expect(real.confirmation_email_md).toBe("Back table.");
  });
});
