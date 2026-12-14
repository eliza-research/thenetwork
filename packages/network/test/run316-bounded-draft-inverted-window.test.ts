import { describe, expect, test } from "vitest";
import { parseHomeHelpDraft } from "../src/bounded-help.ts";

describe("bounded-draft-inverted-window", () => {
  test("bounded-draft-inverted-window", () => {
    const draft = { task: "MoveFurniture", area: "Williamsburg", alternative: "NoSuitableService", effortMinutes: 60, startsAt: 2000, endsAt: 1000, expiresAt: 3000 };
    expect(parseHomeHelpDraft(draft)).toBeUndefined();
    expect(parseHomeHelpDraft({ ...draft, endsAt: 2500 })).toBeDefined();
  });
});
