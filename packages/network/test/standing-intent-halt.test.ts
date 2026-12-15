import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand halt", () => {
  test("halt reads like pause for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("pause intent 1")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("halt intent 1")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("halt the first one")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 1 } });
  });

  test("halt without an intent target opens nothing", () => {
    expect(standingIntentCommand("halt my photos")).toBeUndefined();
    expect(standingIntentCommand("halt intent")).toBeUndefined();
  });
});
