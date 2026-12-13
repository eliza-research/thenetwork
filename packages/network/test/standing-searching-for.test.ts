import { describe, expect, it } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand searching-for list", () => {
  it("reads the searching form as the list command", () => {
    expect(standingIntentCommand("what am I searching for?")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("what am i looking for")).toEqual({ kind: "ListIntents", page: 1 });
  });
  it("controls: other questions are not commands", () => {
    expect(standingIntentCommand("what am I doing tomorrow?")).toBeUndefined();
  });
});
