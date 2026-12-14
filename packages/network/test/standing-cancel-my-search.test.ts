import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-cancel-my-search", () => {
  test("standing-cancel-my-search", () => {
    expect(standingIntentCommand("cancel my search")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("close it")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
  });
});
