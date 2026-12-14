import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-close-my-search", () => {
  test("standing-close-my-search", () => {
    expect(standingIntentCommand("close my search")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("close it")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
  });
});
