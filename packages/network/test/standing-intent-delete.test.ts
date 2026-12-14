import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand delete", () => {
  test("delete closes a standing intent like close, by position and ordinal", () => {
    expect(standingIntentCommand("close intent 1")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("delete intent 1")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("delete my intent 2")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("delete the second one")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 2 } });
  });

  test("deleting without a named intent or something else opens nothing", () => {
    expect(standingIntentCommand("delete intent")).toBeUndefined();
    expect(standingIntentCommand("delete my phone")).toBeUndefined();
  });
});
