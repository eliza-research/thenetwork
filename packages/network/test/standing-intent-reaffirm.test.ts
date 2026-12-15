import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand reaffirm", () => {
  test("reaffirm reads like keep for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("keep intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("reaffirm intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("reaffirm the first one")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
  });

  test("reaffirm without an intent target opens nothing", () => {
    expect(standingIntentCommand("reaffirm my photos")).toBeUndefined();
    expect(standingIntentCommand("reaffirm intent")).toBeUndefined();
  });
});
