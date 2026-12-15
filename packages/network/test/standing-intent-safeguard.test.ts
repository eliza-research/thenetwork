import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand safeguard", () => {
  test("safeguard reads like keep for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("keep intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("safeguard intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("safeguard the first one")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
  });

  test("safeguard without an intent target opens nothing", () => {
    expect(standingIntentCommand("safeguard my photos")).toBeUndefined();
    expect(standingIntentCommand("safeguard intent")).toBeUndefined();
  });
});
