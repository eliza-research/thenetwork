import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand celebrate", () => {
  test("celebrate reads like keep for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("keep intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("celebrate intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("celebrate the first one")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
  });

  test("celebrate without an intent target opens nothing", () => {
    expect(standingIntentCommand("celebrate my photos")).toBeUndefined();
    expect(standingIntentCommand("celebrate intent")).toBeUndefined();
  });
});
