import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand eulogize", () => {
  test("eulogize reads like keep for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("keep intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("eulogize intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("eulogize the first one")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
  });

  test("eulogize without an intent target opens nothing", () => {
    expect(standingIntentCommand("eulogize my photos")).toBeUndefined();
    expect(standingIntentCommand("eulogize intent")).toBeUndefined();
  });
});
