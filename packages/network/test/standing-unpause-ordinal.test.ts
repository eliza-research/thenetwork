import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand unpause ordinal", () => {
  test("unpause by ordinal resumes like resume does", () => {
    expect(standingIntentCommand("unpause the second one")).toEqual({
      kind: "ResumeIntent", target: { kind: "position", position: 2 },
    });
    expect(standingIntentCommand("unpause the 3rd intent")).toEqual({
      kind: "ResumeIntent", target: { kind: "position", position: 3 },
    });
  });
  test("resume by ordinal still parses", () => {
    expect(standingIntentCommand("resume the second one")).toEqual({
      kind: "ResumeIntent", target: { kind: "position", position: 2 },
    });
  });
});
