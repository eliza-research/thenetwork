import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing snooze intent", () => {
  test("standing snooze intent", () => {
    expect(standingIntentCommand("snooze intent 2")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("pause intent 2")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
  });
});
