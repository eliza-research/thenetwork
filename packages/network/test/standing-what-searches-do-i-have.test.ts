import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-what-searches-do-i-have", () => {
  test("standing-what-searches-do-i-have", () => {
    expect(standingIntentCommand("what searches do i have")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("what am i looking for")).toEqual({ kind: "ListIntents", page: 1 });
  });
});
