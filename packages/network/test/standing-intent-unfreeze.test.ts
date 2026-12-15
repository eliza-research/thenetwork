import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand unfreeze", () => {
  test("unfreeze reads like resume for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("resume intent 1")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("unfreeze intent 1")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("unfreeze the first one")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 1 } });
  });

  test("unfreeze without an intent target opens nothing", () => {
    expect(standingIntentCommand("unfreeze my photos")).toBeUndefined();
    expect(standingIntentCommand("unfreeze intent")).toBeUndefined();
  });
});
