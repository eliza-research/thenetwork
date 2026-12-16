import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand enjoy", () => {
  test("enjoy reads like keep for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("keep intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("enjoy intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("enjoy the first one")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
  });

  test("enjoy without an intent target opens nothing", () => {
    expect(standingIntentCommand("enjoy my photos")).toBeUndefined();
    expect(standingIntentCommand("enjoy intent")).toBeUndefined();
  });
});
