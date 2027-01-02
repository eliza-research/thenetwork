import { describe, expect, test } from "vitest";
import { enrollmentApps, enrollmentReading, lookingFor, lookingForReading } from "../src/looking-for.ts";

describe("enrollmentReading trailing 'only' after comma-separated refusal", () => {
  test("preserves trailing 'only' as an explicit affirmative choice after a refusal", () => {
    expect(enrollmentReading("no work, friends only")).toEqual({
      friendship: "MentionWanted",
      love: "MentionAbsent",
      work: "MentionRefused",
      everything: false,
    });
    expect(enrollmentApps("no work, friends only")).toEqual(["friendship"]);
    expect(lookingFor("no work, friends only")).toEqual(["friendship"]);

    expect(enrollmentReading("no dating, friends only")).toEqual({
      friendship: "MentionWanted",
      love: "MentionRefused",
      work: "MentionAbsent",
      everything: false,
    });
    expect(enrollmentApps("no dating, friends only")).toEqual(["friendship"]);

    expect(enrollmentReading("no work, no dating, friends only")).toEqual({
      friendship: "MentionWanted",
      love: "MentionRefused",
      work: "MentionRefused",
      everything: false,
    });
    expect(enrollmentApps("no work, no dating, friends only")).toEqual(["friendship"]);

    expect(enrollmentReading("no dating, work only, please")).toEqual({
      friendship: "MentionAbsent",
      love: "MentionRefused",
      work: "MentionWanted",
      everything: false,
    });
    expect(enrollmentApps("no dating, work only, please")).toEqual(["career"]);
  });

  test("keeps comma-propagated refusal when the trailing clause has no explicit choice marker", () => {
    expect(enrollmentReading("no work, friends")).toEqual({
      friendship: "MentionRefused",
      love: "MentionAbsent",
      work: "MentionRefused",
      everything: false,
    });
    expect(lookingForReading("no work and no dating, friends")).toEqual({
      friendship: "MentionRefused",
      love: "MentionRefused",
      work: "MentionRefused",
      everything: false,
    });
  });

  test("keeps standalone 'friends only' and refusal-with-only intact", () => {
    expect(enrollmentApps("friends only")).toEqual(["friendship"]);
    expect(enrollmentApps("friends only, please")).toEqual(["friendship"]);
    expect(enrollmentReading("no work only")).toEqual({
      friendship: "MentionAbsent",
      love: "MentionAbsent",
      work: "MentionRefused",
      everything: false,
    });
  });
});
