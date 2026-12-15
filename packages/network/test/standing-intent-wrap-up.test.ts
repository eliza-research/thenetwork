import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand wrap up", () => {
  test("wrap up reads like close for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("close intent 1")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("wrap up intent 1")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("wrap up the first one")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
  });

  test("wrap up without an intent target opens nothing", () => {
    expect(standingIntentCommand("wrap up my photos")).toBeUndefined();
    expect(standingIntentCommand("wrap up intent")).toBeUndefined();
  });
});
