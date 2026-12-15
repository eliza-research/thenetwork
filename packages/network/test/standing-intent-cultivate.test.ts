import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand cultivate", () => {
  test("cultivate reads like keep for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("keep intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("cultivate intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("cultivate the first one")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
  });

  test("cultivate without an intent target opens nothing", () => {
    expect(standingIntentCommand("cultivate my photos")).toBeUndefined();
    expect(standingIntentCommand("cultivate intent")).toBeUndefined();
  });
});
