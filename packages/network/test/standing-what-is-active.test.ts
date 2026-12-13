import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";
describe("standingIntentCommand what is active", () => {
  test("what is active reads as the list", () => {
    expect(standingIntentCommand("what is active?")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("what's active")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("what is active today")).toBeUndefined();
  });
});
