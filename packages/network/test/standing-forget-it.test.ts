import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-forget-it", () => {
  test("standing-forget-it", () => {
    expect(standingIntentCommand("forget it")).toEqual({ kind: "UndoIntent" });
    expect(standingIntentCommand("undo")).toEqual({ kind: "UndoIntent" });
  });
});
