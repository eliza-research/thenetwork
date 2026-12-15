import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand nurture", () => {
  test("nurture reads like keep for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("keep intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("nurture intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("nurture the first one")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
  });

  test("nurture without an intent target opens nothing", () => {
    expect(standingIntentCommand("nurture my photos")).toBeUndefined();
    expect(standingIntentCommand("nurture intent")).toBeUndefined();
  });
});
