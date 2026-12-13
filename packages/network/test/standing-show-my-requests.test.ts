import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-show-my-requests", () => {
  test("standing-show-my-requests", () => {
    expect(standingIntentCommand("show my requests")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("show my intents")).toEqual({ kind: "ListIntents", page: 1 });
  });
});
