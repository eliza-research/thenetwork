import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand remove", () => {
  test("remove closes a standing intent like close, by position and ordinal", () => {
    expect(standingIntentCommand("close intent 1")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("remove intent 1")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("remove my intent 2")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("remove the second one")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 2 } });
  });

  test("removing without a named intent or something else opens nothing", () => {
    expect(standingIntentCommand("remove intent")).toBeUndefined();
    expect(standingIntentCommand("remove my phone")).toBeUndefined();
  });
});
