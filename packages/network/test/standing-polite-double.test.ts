import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand stacked courtesy phrases", () => {
  test("two courtesy heads read like one", () => {
    expect(standingIntentCommand("thanks, please pause 2"))
      .toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("please, thank you, close the first"))
      .toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
  });

  test("two courtesy tails read like one", () => {
    expect(standingIntentCommand("pause 2 please, thanks"))
      .toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("resume 3, thanks a lot, please!"))
      .toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 3 } });
  });

  test("a single head and tail still read, and non-commands stay unread", () => {
    expect(standingIntentCommand("please pause 2, thanks"))
      .toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("thanks, please close the door")).toBeUndefined();
    expect(standingIntentCommand("thanks, please")).toBeUndefined();
  });
});
