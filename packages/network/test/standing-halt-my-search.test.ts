import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-halt-my-search", () => {
  test("standing-halt-my-search", () => {
    expect(standingIntentCommand("halt my search")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("close it")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
  });
});
