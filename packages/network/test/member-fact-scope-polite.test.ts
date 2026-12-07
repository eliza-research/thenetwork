import { describe, expect, it } from "vitest";
import { memberFactCommand } from "../service/member-fact-command.ts";

describe("polite saved-fact scope command", () => {
  it("reads a scope command with a polite tail", () => {
    expect(memberFactCommand("Please set fact scope #1 to private")).toEqual({ kind: "scope", ref: "1", scope: "agent_private" });
    expect(memberFactCommand("pls, set fact scope 2 to matching")).toEqual({ kind: "scope", ref: "2", scope: "matchable" });
    expect(memberFactCommand("SET FACT SCOPE #1 TO private please")).toEqual({ kind: "scope", ref: "1", scope: "agent_private" });
    expect(memberFactCommand("Set fact scope 2 to matching, thanks")).toEqual({ kind: "scope", ref: "2", scope: "matchable" });
    expect(memberFactCommand("set fact scope #3 to shareable, thank you so much!")).toEqual({ kind: "scope", ref: "3", scope: "shareable" });
    expect(memberFactCommand(`SET FACT SCOPE pfr_${"a".repeat(32)} TO agent_private please.`)).toEqual({
      kind: "scope", ref: `pfr_${"a".repeat(32)}`, scope: "agent_private",
    });
  });

  it("keeps non-direct scope texts invalid", () => {
    expect(memberFactCommand("set fact scope #1 to private please tomorrow")).toEqual({ kind: "invalid" });
    expect(memberFactCommand("she said set fact scope #1 to private please")).toBeUndefined();
    expect(memberFactCommand("set fact scope #1 to private?")).toEqual({ kind: "invalid" });
    expect(memberFactCommand("set fact scope #1 to private, if you can")).toEqual({ kind: "invalid" });
    expect(memberFactCommand("set fact scope #1 to everyone please")).toEqual({ kind: "invalid" });
  });
});
