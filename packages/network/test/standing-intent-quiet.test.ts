import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand quiet", () => {
  test("quiet reads like pause for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("pause intent 1")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("quiet intent 1")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("quiet the first one")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 1 } });
  });

  test("quiet without an intent target opens nothing", () => {
    expect(standingIntentCommand("quiet my photos")).toBeUndefined();
    expect(standingIntentCommand("quiet intent")).toBeUndefined();
  });
});
