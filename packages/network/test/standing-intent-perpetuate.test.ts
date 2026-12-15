import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand perpetuate", () => {
  test("perpetuate reads like keep for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("keep intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("perpetuate intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("perpetuate the first one")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
  });

  test("perpetuate without an intent target opens nothing", () => {
    expect(standingIntentCommand("perpetuate my photos")).toBeUndefined();
    expect(standingIntentCommand("perpetuate intent")).toBeUndefined();
  });
});
