import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand strengthen", () => {
  test("strengthen reads like keep for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("keep intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("strengthen intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("strengthen the first one")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
  });

  test("strengthen without an intent target opens nothing", () => {
    expect(standingIntentCommand("strengthen my photos")).toBeUndefined();
    expect(standingIntentCommand("strengthen intent")).toBeUndefined();
  });
});
