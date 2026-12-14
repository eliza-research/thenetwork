import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-view-my-searches", () => {
  test("standing-view-my-searches", () => {
    expect(standingIntentCommand("view my searches")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("list my intents")).toEqual({ kind: "ListIntents", page: 1 });
  });
});
