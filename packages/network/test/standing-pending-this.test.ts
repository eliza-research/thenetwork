import { describe, expect, it } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand pending this forms", () => {
  it("reads this like that for the pending target", () => {
    expect(standingIntentCommand("close this")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("keep this")).toEqual({ kind: "KeepIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("undo this")).toEqual({ kind: "UndoIntent" });
  });
  it("controls: that forms still read, longer phrases do not", () => {
    expect(standingIntentCommand("close that")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("close this one")).toBeUndefined();
  });
});
