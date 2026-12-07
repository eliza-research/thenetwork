import { describe, expect, it } from "vitest";
import { memberFactCommand } from "../service/member-fact-command.ts";

describe("polite saved-fact correction command", () => {
  it("reads a correction with a polite head", () => {
    expect(memberFactCommand("please correct fact #1 to dog owner")).toEqual({
      kind: "correct", ref: "1", value: "dog owner",
    });
    expect(memberFactCommand("Thanks, edit fact #2 to night owl")).toEqual({
      kind: "correct", ref: "2", value: "night owl",
    });
    expect(memberFactCommand("thank you so much, CORRECT FACT #3 TO trail runner")).toEqual({
      kind: "correct", ref: "3", value: "trail runner",
    });
    expect(memberFactCommand("please correct fact #1 to dog owner please")).toEqual({
      kind: "correct", ref: "1", value: "dog owner",
    });
    expect(memberFactCommand("correct fact #1 to dog owner pls")).toEqual({
      kind: "correct", ref: "1", value: "dog owner",
    });
    expect(memberFactCommand("edit fact #2 to night owl, thanks")).toEqual({
      kind: "correct", ref: "2", value: "night owl",
    });
    expect(memberFactCommand("correct fact #3 to trail runner thank you so much")).toEqual({
      kind: "correct", ref: "3", value: "trail runner",
    });
  });

  it("keeps non-direct correction texts unread", () => {
    expect(memberFactCommand("she said please correct fact #1 to dog owner")).toBeUndefined();
    expect(memberFactCommand("\"please correct fact #1 to dog owner\"")).toBeUndefined();
    expect(memberFactCommand("if you can, correct fact #1 to dog owner")).toBeUndefined();
  });
});
