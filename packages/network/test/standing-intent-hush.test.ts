import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand hush", () => {
  test("hush reads like pause for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("pause intent 1")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("hush intent 1")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("hush the first one")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 1 } });
  });

  test("hush without an intent target opens nothing", () => {
    expect(standingIntentCommand("hush my photos")).toBeUndefined();
    expect(standingIntentCommand("hush intent")).toBeUndefined();
  });
});
