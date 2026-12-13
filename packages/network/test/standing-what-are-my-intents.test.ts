import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing what are my intents", () => {
  test("standing what are my intents", () => {
    expect(standingIntentCommand("what are my intents")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("list my intents")).toEqual({ kind: "ListIntents", page: 1 });
  });
});
