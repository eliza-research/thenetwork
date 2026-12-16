import { describe, expect, it } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("undo that standing-intent command", () => {
  it("reads undo it/that like bare undo, close that and keep it", () => {
    expect(standingIntentCommand("undo")).toEqual({ kind: "UndoIntent" });
    expect(standingIntentCommand("undo that")).toEqual({ kind: "UndoIntent" });
    expect(standingIntentCommand("undo it")).toEqual({ kind: "UndoIntent" });
    expect(standingIntentCommand("close that")?.kind).toBe("CloseIntent");
  });

  it("keeps other undo objects unread", () => {
    expect(standingIntentCommand("undo this")).toBeUndefined();
  });
});
