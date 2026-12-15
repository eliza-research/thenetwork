import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand deactivate", () => {
  test("deactivate reads like pause for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("pause intent 1")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("deactivate intent 1")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("deactivate the first one")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 1 } });
  });

  test("deactivate without an intent target opens nothing", () => {
    expect(standingIntentCommand("deactivate my photos")).toBeUndefined();
    expect(standingIntentCommand("deactivate intent")).toBeUndefined();
  });
});
