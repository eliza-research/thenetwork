import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand sponsor", () => {
  test("sponsor reads like keep for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("keep intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("sponsor intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("sponsor the first one")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
  });

  test("sponsor without an intent target opens nothing", () => {
    expect(standingIntentCommand("sponsor my photos")).toBeUndefined();
    expect(standingIntentCommand("sponsor intent")).toBeUndefined();
  });
});
