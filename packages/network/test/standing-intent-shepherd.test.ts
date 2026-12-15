import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand shepherd", () => {
  test("shepherd reads like keep for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("keep intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("shepherd intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("shepherd the first one")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
  });

  test("shepherd without an intent target opens nothing", () => {
    expect(standingIntentCommand("shepherd my photos")).toBeUndefined();
    expect(standingIntentCommand("shepherd intent")).toBeUndefined();
  });
});
