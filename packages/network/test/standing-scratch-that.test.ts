import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-scratch-that", () => {
  test("standing-scratch-that", () => {
    expect(standingIntentCommand("scratch that")).toEqual({ kind: "UndoIntent" });
    expect(standingIntentCommand("undo")).toEqual({ kind: "UndoIntent" });
  });
});
