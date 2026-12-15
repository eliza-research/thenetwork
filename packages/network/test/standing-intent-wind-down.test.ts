import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand wind down", () => {
  test("wind down reads like close for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("close intent 1")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("wind down intent 1")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("wind down the first one")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
  });

  test("wind down without an intent target opens nothing", () => {
    expect(standingIntentCommand("wind down my photos")).toBeUndefined();
    expect(standingIntentCommand("wind down intent")).toBeUndefined();
  });
});
