import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-never-mind", () => {
  test("standing-never-mind", () => {
    expect(standingIntentCommand("never mind")).toEqual({ kind: "UndoIntent" });
    expect(standingIntentCommand("undo")).toEqual({ kind: "UndoIntent" });
  });
});
