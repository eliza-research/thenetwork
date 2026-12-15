import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand champion", () => {
  test("champion reads like keep for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("keep intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("champion intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("champion the first one")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
  });

  test("champion without an intent target opens nothing", () => {
    expect(standingIntentCommand("champion my photos")).toBeUndefined();
    expect(standingIntentCommand("champion intent")).toBeUndefined();
  });
});
