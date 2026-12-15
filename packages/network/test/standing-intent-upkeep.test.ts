import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand upkeep", () => {
  test("upkeep reads like keep for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("keep intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("upkeep intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("upkeep the first one")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
  });

  test("upkeep without an intent target opens nothing", () => {
    expect(standingIntentCommand("upkeep my photos")).toBeUndefined();
    expect(standingIntentCommand("upkeep intent")).toBeUndefined();
  });
});
