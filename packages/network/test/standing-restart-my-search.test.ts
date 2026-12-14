import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-restart-my-search", () => {
  test("standing-restart-my-search", () => {
    expect(standingIntentCommand("restart my search")).toEqual({ kind: "ResumeIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("close it")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
  });
});
