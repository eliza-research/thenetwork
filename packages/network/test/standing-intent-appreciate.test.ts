import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand appreciate", () => {
  test("appreciate reads like keep for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("keep intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("appreciate intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("appreciate the first one")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
  });

  test("appreciate without an intent target opens nothing", () => {
    expect(standingIntentCommand("appreciate my photos")).toBeUndefined();
    expect(standingIntentCommand("appreciate intent")).toBeUndefined();
  });
});
