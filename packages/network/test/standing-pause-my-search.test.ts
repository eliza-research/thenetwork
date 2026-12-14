import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-pause-my-search", () => {
  test("standing-pause-my-search", () => {
    expect(standingIntentCommand("pause my search")).toEqual({ kind: "PauseIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("close it")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
  });
});
