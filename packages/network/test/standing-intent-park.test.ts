import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand park", () => {
  test("park reads like pause for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("pause intent 1")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("park intent 1")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("park the first one")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 1 } });
  });

  test("park without an intent target opens nothing", () => {
    expect(standingIntentCommand("park my photos")).toBeUndefined();
    expect(standingIntentCommand("park intent")).toBeUndefined();
  });
});
