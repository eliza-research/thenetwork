import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand relaunch", () => {
  test("relaunch reads like resume for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("resume intent 1")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("relaunch intent 1")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("relaunch the first one")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 1 } });
  });

  test("relaunch without an intent target opens nothing", () => {
    expect(standingIntentCommand("relaunch my photos")).toBeUndefined();
    expect(standingIntentCommand("relaunch intent")).toBeUndefined();
  });
});
