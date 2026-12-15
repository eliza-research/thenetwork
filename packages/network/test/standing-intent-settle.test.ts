import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand settle", () => {
  test("settle reads like close for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("close intent 1")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("settle intent 1")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("settle the first one")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
  });

  test("settle without an intent target opens nothing", () => {
    expect(standingIntentCommand("settle my photos")).toBeUndefined();
    expect(standingIntentCommand("settle intent")).toBeUndefined();
  });
});
