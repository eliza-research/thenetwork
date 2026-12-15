import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("net-standing-show-me-intents", () => {
  test("net-standing-show-me-intents", () => {
    expect(standingIntentCommand("show me my intents")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("list my intents 2")).toEqual({ kind: "ListIntents", page: 2 });
  });
});
