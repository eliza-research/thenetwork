import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand approve", () => {
  test("approve reads like keep for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("keep intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("approve intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("approve the first one")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
  });

  test("approve without an intent target opens nothing", () => {
    expect(standingIntentCommand("approve my photos")).toBeUndefined();
    expect(standingIntentCommand("approve intent")).toBeUndefined();
  });
});
