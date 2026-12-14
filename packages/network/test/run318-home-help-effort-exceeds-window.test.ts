import { describe, expect, test } from "vitest";
import { parseHomeHelpDraft } from "../src/bounded-help.ts";

describe("home-help-effort-exceeds-window", () => {
  test("home-help-effort-exceeds-window", () => {
    const draft = { task: "CarryBoxes", area: "Chelsea", alternative: "NoSuitableService", effortMinutes: 120, startsAt: 1_000_000, endsAt: 1_000_000 + 60 * 60_000, expiresAt: 2_000_000 };
    expect(parseHomeHelpDraft(draft)).toBeUndefined();
    expect(parseHomeHelpDraft({ ...draft, effortMinutes: 60 })).toBeDefined();
  });
});
