import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-pause-that", () => {
  test("standing-pause-that", () => {
    expect(standingIntentCommand("pause that")).toEqual({ kind: "PauseIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("close it")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
  });
});
