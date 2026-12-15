import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand withdraw", () => {
  test("withdraw reads like close for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("close intent 1")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("withdraw intent 1")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("withdraw the first one")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
  });

  test("withdraw without an intent target opens nothing", () => {
    expect(standingIntentCommand("withdraw my photos")).toBeUndefined();
    expect(standingIntentCommand("withdraw intent")).toBeUndefined();
  });
});
