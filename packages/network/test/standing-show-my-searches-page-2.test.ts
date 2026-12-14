import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-show-my-searches-page-2", () => {
  test("standing-show-my-searches-page-2", () => {
    expect(standingIntentCommand("show my searches page 2")).toEqual({ kind: "ListIntents", page: 2 });
    expect(standingIntentCommand("list my intents")).toEqual({ kind: "ListIntents", page: 1 });
  });
});
