import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-continue-my-search", () => {
  test("standing-continue-my-search", () => {
    expect(standingIntentCommand("continue my search")).toEqual({ kind: "KeepIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("close it")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
  });
});
