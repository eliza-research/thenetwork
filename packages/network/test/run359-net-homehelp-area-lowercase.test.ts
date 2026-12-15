import { describe, expect, test } from "vitest";
import { parseHomeHelpDraft } from "../src/bounded-help.ts";

describe("net-homehelp-area-lowercase", () => {
  test("net-homehelp-area-lowercase", () => {
    const draft = parseHomeHelpDraft({ task: "MoveFurniture", area: "park slope", alternative: "NoSuitableService", effortMinutes: 30, startsAt: 1000, endsAt: 2000, expiresAt: 3000 });
    expect(draft?.area).toBe("Park Slope");
  });
});
