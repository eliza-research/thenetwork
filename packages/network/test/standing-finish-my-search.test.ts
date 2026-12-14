import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-finish-my-search", () => {
  test("standing-finish-my-search", () => {
    expect(standingIntentCommand("finish my search")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("close it")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
  });
});
