import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-show-my-searches", () => {
  test("standing-show-my-searches", () => {
    expect(standingIntentCommand("show my searches")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("list my intents")).toEqual({ kind: "ListIntents", page: 1 });
  });
});
