import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-whats-on-my-list", () => {
  test("standing-whats-on-my-list", () => {
    expect(standingIntentCommand("what's on my list")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("what am i looking for")).toEqual({ kind: "ListIntents", page: 1 });
  });
});
