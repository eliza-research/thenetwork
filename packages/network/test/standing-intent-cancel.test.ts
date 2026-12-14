import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand cancel", () => {
  test("cancel closes a standing intent like close, by position and ordinal", () => {
    expect(standingIntentCommand("close intent 1")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("cancel intent 1")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("cancel my intent 2")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("cancel the second one")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 2 } });
  });

  test("cancelling without a named intent or something else opens nothing", () => {
    expect(standingIntentCommand("cancel intent")).toBeUndefined();
    expect(standingIntentCommand("cancel my phone")).toBeUndefined();
  });
});
