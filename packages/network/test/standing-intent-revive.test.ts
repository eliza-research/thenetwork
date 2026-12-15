import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand revive", () => {
  test("revive reads like resume for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("resume intent 1")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("revive intent 1")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("revive the first one")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 1 } });
  });

  test("revive without an intent target opens nothing", () => {
    expect(standingIntentCommand("revive my photos")).toBeUndefined();
    expect(standingIntentCommand("revive intent")).toBeUndefined();
  });
});
