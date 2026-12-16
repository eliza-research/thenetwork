import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand handle", () => {
  test("handle reads like keep for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("keep intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("handle intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("handle the first one")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
  });

  test("handle without an intent target opens nothing", () => {
    expect(standingIntentCommand("handle my photos")).toBeUndefined();
    expect(standingIntentCommand("handle intent")).toBeUndefined();
  });
});
