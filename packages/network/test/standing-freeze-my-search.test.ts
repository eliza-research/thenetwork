import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-freeze-my-search", () => {
  test("standing-freeze-my-search", () => {
    expect(standingIntentCommand("freeze my search")).toEqual({ kind: "PauseIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("close it")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
  });
});
