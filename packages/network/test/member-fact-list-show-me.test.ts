import { describe, expect, test } from "vitest";
import { memberFactCommand } from "../service/member-fact-command.ts";

// "Show my facts" lists the member's saved facts; "show me my facts" is the
// same direct request with the recipient named, like "show me my tags".
describe("saved-fact list with a show-me request", () => {
  test("a show-me list request reads as the member's own list", () => {
    expect(memberFactCommand("show me my facts")).toEqual({ kind: "list", page: 1 });
    expect(memberFactCommand("Show me my facts.")).toEqual({ kind: "list", page: 1 });
    expect(memberFactCommand("show me my facts page 2")).toEqual({ kind: "list", page: 2 });
    expect(memberFactCommand("show my facts")).toEqual({ kind: "list", page: 1 });
    expect(memberFactCommand("show me my saved facts")).toEqual({ kind: "list", page: 1 });
    expect(memberFactCommand("show me my stored facts")).toEqual({ kind: "list", page: 1 });
    expect(memberFactCommand("show my current facts page 2")).toEqual({ kind: "list", page: 2 });
  });

  test("another person's facts and quoted or conditional forms do not list", () => {
    for (const text of [
      "show me her facts",
      "show me their facts",
      "show me the facts about her",
      "she said show me my facts",
      "don't show me my facts",
    ]) {
      expect(memberFactCommand(text), text).toBeUndefined();
    }
    expect(memberFactCommand("show me my facts if it rains")).toEqual({ kind: "invalid" });
  });
});
