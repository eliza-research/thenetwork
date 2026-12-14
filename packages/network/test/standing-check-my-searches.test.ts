import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-check-my-searches", () => {
  test("standing-check-my-searches", () => {
    expect(standingIntentCommand("check my searches")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("list my intents")).toEqual({ kind: "ListIntents", page: 1 });
  });
});
