import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-show-my-standing-searches", () => {
  test("standing-show-my-standing-searches", () => {
    expect(standingIntentCommand("show my standing searches")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("list my intents")).toEqual({ kind: "ListIntents", page: 1 });
  });
});
