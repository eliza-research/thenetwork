import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand enshrine", () => {
  test("enshrine reads like keep for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("keep intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("enshrine intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("enshrine the first one")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
  });

  test("enshrine without an intent target opens nothing", () => {
    expect(standingIntentCommand("enshrine my photos")).toBeUndefined();
    expect(standingIntentCommand("enshrine intent")).toBeUndefined();
  });
});
