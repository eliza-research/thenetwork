import { describe, expect, test } from "vitest";
import { parseHomeHelpDraft } from "../src/bounded-help.ts";

const draft = (fields: Record<string, unknown> = {}) => ({
  task: "MoveFurniture", area: "Greenpoint", alternative: "ServiceUnavailable",
  effortMinutes: 30, startsAt: 1_800_000_000_000, endsAt: 1_800_003_600_000, expiresAt: 1_799_996_400_000,
  ...fields,
});

describe("parseHomeHelpDraft window", () => {
  test("an inverted, zero-length or late-expiring window does not parse", () => {
    expect(parseHomeHelpDraft(draft({ endsAt: 1_799_996_400_000 }))).toBeUndefined();
    expect(parseHomeHelpDraft(draft({ endsAt: 1_800_000_000_000 }))).toBeUndefined();
    expect(parseHomeHelpDraft(draft({ expiresAt: 1_800_000_060_000 }))).toBeUndefined();
    expect(parseHomeHelpDraft(draft({ effortMinutes: 61 }))).toBeUndefined();
  });

  test("a forward window that fits its effort still parses", () => {
    expect(parseHomeHelpDraft(draft())).toEqual(draft());
    expect(parseHomeHelpDraft(draft({ effortMinutes: 60, expiresAt: 1_800_000_000_000 })))
      .toEqual(draft({ effortMinutes: 60, expiresAt: 1_800_000_000_000 }));
  });
});
