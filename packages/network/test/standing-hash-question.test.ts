import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand hash and question-mark forms", () => {
  test("a hash-numbered position is read like the bare number", () => {
    expect(standingIntentCommand("pause #2")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("close my intent #3")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 3 } });
  });

  test("a question-mark tail is read like the full-stop tail", () => {
    expect(standingIntentCommand("pause 2?")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("undo?")).toEqual({ kind: "UndoIntent" });
  });

  test("controls stay unread", () => {
    expect(standingIntentCommand("pause #0")).toBeUndefined();
    expect(standingIntentCommand("pause the music")).toBeUndefined();
  });
});
