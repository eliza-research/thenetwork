import { describe, expect, test } from "vitest";
import {
  enrollmentApps,
  enrollmentReading,
  lookingFor,
  lookingForReading,
} from "../src/looking-for.ts";

describe("platform/looking-for hardening", () => {
  test("recognizes suffix refusals followed by contrast conjunctions without a comma", () => {
    const reading = lookingForReading("Dating is not for me but friends would be great");
    expect(reading.love).toBe("MentionRefused");
    expect(reading.friendship).toBe("MentionWanted");
    expect(lookingFor("Dating is not for me but friends would be great")).toEqual(["friendship"]);

    const thoughReading = lookingForReading("Work isn't my thing though friends would be great");
    expect(thoughReading.work).toBe("MentionRefused");
    expect(thoughReading.friendship).toBe("MentionWanted");
  });

  test("preserves trailing 'only' as an explicit choice after a prior refusal in enrollmentReading", () => {
    const trailingOnly = enrollmentReading("No dating, friends only");
    const leadingOnly = enrollmentReading("No dating, only friends");
    expect(trailingOnly).toEqual(leadingOnly);
    expect(trailingOnly.love).toBe("MentionRefused");
    expect(trailingOnly.friendship).toBe("MentionWanted");
    expect(enrollmentApps("No dating, friends only")).toEqual(["friendship"]);
    expect(enrollmentApps("friends only")).toEqual(["friendship"]);
  });

  test("fails closed to empty reading on non-string runtime inputs", () => {
    expect(enrollmentReading(null as unknown as string)).toEqual({
      friendship: "MentionAbsent",
      love: "MentionAbsent",
      work: "MentionAbsent",
      everything: false,
    });
    expect(lookingForReading(undefined as unknown as string)).toEqual({
      friendship: "MentionAbsent",
      love: "MentionAbsent",
      work: "MentionAbsent",
      everything: false,
    });
  });
});
