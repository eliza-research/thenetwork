import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";
describe("standingIntentCommand pending pause/resume", () => {
  test("pause/resume pending forms read like close/keep", () => {
    expect(standingIntentCommand("pause it")).toEqual({ kind: "PauseIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("resume that")).toEqual({ kind: "ResumeIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("unpause this")).toEqual({ kind: "ResumeIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("pause 2")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
  });
});
