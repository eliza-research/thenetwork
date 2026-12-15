import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand discontinue", () => {
  test("discontinue reads like close for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("close intent 1")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("discontinue intent 1")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("discontinue the first one")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
  });

  test("discontinue without an intent target opens nothing", () => {
    expect(standingIntentCommand("discontinue my photos")).toBeUndefined();
    expect(standingIntentCommand("discontinue intent")).toBeUndefined();
  });
});
