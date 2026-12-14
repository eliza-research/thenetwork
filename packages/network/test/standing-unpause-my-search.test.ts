import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-unpause-my-search", () => {
  test("standing-unpause-my-search", () => {
    expect(standingIntentCommand("unpause my search")).toEqual({ kind: "ResumeIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("close it")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
  });
});
