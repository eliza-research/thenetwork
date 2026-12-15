import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand restart", () => {
  test("restart reads like resume for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("resume intent 1")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("restart intent 1")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("restart the first one")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 1 } });
  });

  test("restart without an intent target opens nothing", () => {
    expect(standingIntentCommand("restart my photos")).toBeUndefined();
    expect(standingIntentCommand("restart intent")).toBeUndefined();
  });
});
