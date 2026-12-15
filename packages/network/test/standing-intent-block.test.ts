import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand block", () => {
  test("block reads like close for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("close intent 1")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("block intent 1")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("block the first one")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
  });

  test("block without an intent target opens nothing", () => {
    expect(standingIntentCommand("block my photos")).toBeUndefined();
    expect(standingIntentCommand("block intent")).toBeUndefined();
  });
});
