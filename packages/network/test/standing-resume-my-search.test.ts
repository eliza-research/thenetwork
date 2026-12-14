import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-resume-my-search", () => {
  test("standing-resume-my-search", () => {
    expect(standingIntentCommand("resume my search")).toEqual({ kind: "ResumeIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("close it")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
  });
});
