import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

// spec/standingIntentManagement.md: a member can list the things the Network
// is looking for. "show the intents" names that same list with a definite
// article instead of "my", like "show the facts" for the saved-facts list.
describe("standing intent list with a definite article", () => {
  test("a definite-article list request reads as the member's own list", () => {
    expect(standingIntentCommand("show the intents")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("list the intents")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("Show the standing intents.")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("list the standing intents page 2")).toEqual({ kind: "ListIntents", page: 2 });
    expect(standingIntentCommand("show the intents 2, thanks")).toEqual({ kind: "ListIntents", page: 2 });
    expect(standingIntentCommand("please list the intents")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("list my intents")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("show me the intents")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("show me my intents")).toEqual({ kind: "ListIntents", page: 1 });
  });

  test("another person's intents and quoted or conditional forms do not list", () => {
    for (const text of [
      "show their intents",
      "show me their intents",
      "show his intents",
      "show the intent",
      "show the intents about climbing",
      "she said show the intents",
      "show the intents if it rains",
    ]) {
      expect(standingIntentCommand(text), text).toBeUndefined();
    }
  });
});
