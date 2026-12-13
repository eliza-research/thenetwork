import { describe, expect, test } from "vitest";
import { CANONICAL_OUTREACH_PLATFORMS, GMAIL_DRAFT_STATUSES } from "../src/types.ts";

describe("outreach platforms / gmail statuses freeze", () => {
  test("both lists are frozen", () => {
    expect(Object.isFrozen(CANONICAL_OUTREACH_PLATFORMS)).toBe(true);
    expect(Object.isFrozen(GMAIL_DRAFT_STATUSES)).toBe(true);
    expect(() => (CANONICAL_OUTREACH_PLATFORMS as unknown as string[]).push("sms")).toThrow();
    expect(GMAIL_DRAFT_STATUSES).toContain("gmail_review");
  });
});
