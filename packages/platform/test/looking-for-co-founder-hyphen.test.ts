import { describe, expect, test } from "vitest";
import { lookingForReading } from "../src/apps.ts";

describe("lookingForReading co-founder spellings", () => {
  test("hyphenated and spaced spellings want work", () => {
    expect(lookingForReading("looking for a co-founder").work).toBe("MentionWanted");
    expect(lookingForReading("looking for co-founders").work).toBe("MentionWanted");
    expect(lookingForReading("looking for a co founder").work).toBe("MentionWanted");
    expect(lookingForReading("looking for a cofounder").work).toBe("MentionWanted");
  });

  test("other readings keep their meaning", () => {
    expect(lookingForReading("looking for friends").work).toBe("MentionAbsent");
    expect(lookingForReading("looking for friends").friends).toBe("MentionWanted");
    expect(lookingForReading("not looking for work, just friends").work).toBe("MentionRefused");
  });
});
