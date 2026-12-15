import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand retire", () => {
  test("retire reads like close for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("close intent 1")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("retire intent 1")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("retire the first one")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
  });

  test("retire without an intent target opens nothing", () => {
    expect(standingIntentCommand("retire my photos")).toBeUndefined();
    expect(standingIntentCommand("retire intent")).toBeUndefined();
  });
});
