import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand hold", () => {
  test("hold reads like pause for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("pause intent 1")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("hold intent 1")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("hold the first one")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 1 } });
  });

  test("hold without an intent target opens nothing", () => {
    expect(standingIntentCommand("hold my photos")).toBeUndefined();
    expect(standingIntentCommand("hold intent")).toBeUndefined();
  });
});
