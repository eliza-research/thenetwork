import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-take-that-back", () => {
  test("standing-take-that-back", () => {
    expect(standingIntentCommand("take that back")).toEqual({ kind: "UndoIntent" });
    expect(standingIntentCommand("undo")).toEqual({ kind: "UndoIntent" });
  });
});
