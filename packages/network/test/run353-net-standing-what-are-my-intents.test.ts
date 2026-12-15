import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("net-standing-what-are-my-intents", () => {
  test("net-standing-what-are-my-intents", () => {
    expect(standingIntentCommand("what are my intents")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("my intents")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("what am i looking for")).toEqual({ kind: "ListIntents", page: 1 });
  });
});
