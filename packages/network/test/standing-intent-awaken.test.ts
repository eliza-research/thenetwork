import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand awaken", () => {
  test("awaken reads like resume for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("resume intent 1")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("awaken intent 1")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("awaken the first one")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 1 } });
  });

  test("awaken without an intent target opens nothing", () => {
    expect(standingIntentCommand("awaken my photos")).toBeUndefined();
    expect(standingIntentCommand("awaken intent")).toBeUndefined();
  });
});
