import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-reopen-my-search", () => {
  test("standing-reopen-my-search", () => {
    expect(standingIntentCommand("reopen my search")).toEqual({ kind: "ResumeIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("close it")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
  });
});
