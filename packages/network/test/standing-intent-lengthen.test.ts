import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand lengthen", () => {
  test("lengthen reads like keep for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("keep intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("lengthen intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("lengthen the first one")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
  });

  test("lengthen without an intent target opens nothing", () => {
    expect(standingIntentCommand("lengthen my photos")).toBeUndefined();
    expect(standingIntentCommand("lengthen intent")).toBeUndefined();
  });
});
