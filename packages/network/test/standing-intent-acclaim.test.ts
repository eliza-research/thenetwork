import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand acclaim", () => {
  test("acclaim reads like keep for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("keep intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("acclaim intent 1")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("acclaim the first one")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 1 } });
  });

  test("acclaim without an intent target opens nothing", () => {
    expect(standingIntentCommand("acclaim my photos")).toBeUndefined();
    expect(standingIntentCommand("acclaim intent")).toBeUndefined();
  });
});
