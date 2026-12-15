import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand abort", () => {
  test("abort reads like close for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("close intent 1")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("abort intent 1")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("abort the first one")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
  });

  test("abort without an intent target opens nothing", () => {
    expect(standingIntentCommand("abort my photos")).toBeUndefined();
    expect(standingIntentCommand("abort intent")).toBeUndefined();
  });
});
