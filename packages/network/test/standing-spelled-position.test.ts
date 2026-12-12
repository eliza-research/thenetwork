import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand spelled page and position", () => {
  test("a spelled page reads like its digits", () => {
    expect(standingIntentCommand("list intents page two")).toEqual({ kind: "ListIntents", page: 2 });
    expect(standingIntentCommand("list my intents two")).toEqual({ kind: "ListIntents", page: 2 });
    expect(standingIntentCommand("list intents page 2")).toEqual({ kind: "ListIntents", page: 2 });
  });

  test("a spelled or number-prefixed position reads like the bare number", () => {
    expect(standingIntentCommand("pause two")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("pause number 2")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("pause intent number two")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("close no. 3")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 3 } });
    expect(standingIntentCommand("pause 2")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
  });

  test("controls stay unread", () => {
    expect(standingIntentCommand("pause zero")).toBeUndefined();
    expect(standingIntentCommand("pause the music")).toBeUndefined();
    expect(standingIntentCommand("list intents page zero")).toBeUndefined();
  });
});
