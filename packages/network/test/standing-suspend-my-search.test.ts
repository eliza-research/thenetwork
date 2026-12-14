import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-suspend-my-search", () => {
  test("standing-suspend-my-search", () => {
    expect(standingIntentCommand("suspend my search")).toEqual({ kind: "PauseIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("close it")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
  });
});
