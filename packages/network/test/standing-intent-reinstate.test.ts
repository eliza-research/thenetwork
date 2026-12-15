import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand reinstate", () => {
  test("reinstate reads like resume for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("resume intent 1")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("reinstate intent 1")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("reinstate the first one")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 1 } });
  });

  test("reinstate without an intent target opens nothing", () => {
    expect(standingIntentCommand("reinstate my photos")).toBeUndefined();
    expect(standingIntentCommand("reinstate intent")).toBeUndefined();
  });
});
