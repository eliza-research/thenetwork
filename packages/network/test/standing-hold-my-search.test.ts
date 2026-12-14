import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-hold-my-search", () => {
  test("standing-hold-my-search", () => {
    expect(standingIntentCommand("hold my search")).toEqual({ kind: "PauseIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("close it")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
  });
});
