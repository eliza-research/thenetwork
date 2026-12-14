import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing intent ordinal commands", () => {
  test("my ordinal intent reads as that position", () => {
    expect(standingIntentCommand("pause my second intent")).toEqual({
      kind: "PauseIntent", target: { kind: "position", position: 2 },
    });
    expect(standingIntentCommand("close my third standing intent")).toEqual({
      kind: "CloseIntent", target: { kind: "position", position: 3 },
    });
    expect(standingIntentCommand("resume the second one")).toEqual({
      kind: "ResumeIntent", target: { kind: "position", position: 2 },
    });
    expect(standingIntentCommand("pause my secondth intent")).toBeUndefined();
    expect(standingIntentCommand("pause my intent")).toBeUndefined();
  });
});
