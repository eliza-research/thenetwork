import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-reactivate-my-search", () => {
  test("standing-reactivate-my-search", () => {
    expect(standingIntentCommand("reactivate my search")).toEqual({ kind: "ResumeIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("close it")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
  });
});
