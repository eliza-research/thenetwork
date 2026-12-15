import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand reinforce", () => {
  test("reinforce reads like keep for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("keep intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("reinforce intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("reinforce the first one")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
  });

  test("reinforce without an intent target opens nothing", () => {
    expect(standingIntentCommand("reinforce my photos")).toBeUndefined();
    expect(standingIntentCommand("reinforce intent")).toBeUndefined();
  });
});
