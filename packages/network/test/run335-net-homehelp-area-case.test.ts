import { describe, expect, test } from "vitest";
import { parseHomeHelpDraft } from "../src/bounded-help.ts";

describe("net-homehelp-area-case", () => {
  test("net-homehelp-area-case", () => {
    const draft = { task: "MoveFurniture", area: " astoria ", alternative: "NoSuitableService", effortMinutes: 30, startsAt: 1000, endsAt: 2000, expiresAt: 3000 };
    expect(parseHomeHelpDraft(draft)?.area).toBe("Astoria");
    expect(parseHomeHelpDraft({ ...draft, area: "Astoria" })?.area).toBe("Astoria"); expect(parseHomeHelpDraft({ ...draft, area: "Nowhere" })).toBeUndefined();
  });
});
