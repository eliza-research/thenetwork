import { describe, expect, test } from "vitest";
import { memberFactCommand } from "../service/member-fact-command.ts";

describe("member fact scope spelling", () => {
  test("the private scope spelled with a hyphen or a space sets the same scope", () => {
    expect(memberFactCommand("set fact scope #1 to agent-private")).toEqual({ kind: "scope", ref: "1", scope: "agent_private" });
    expect(memberFactCommand("set fact scope #1 to agent private")).toEqual({ kind: "scope", ref: "1", scope: "agent_private" });
  });

  test("the spelled scopes keep working", () => {
    expect(memberFactCommand("set fact scope #1 to agent_private")).toEqual({ kind: "scope", ref: "1", scope: "agent_private" });
    expect(memberFactCommand("set fact scope #1 to private")).toEqual({ kind: "scope", ref: "1", scope: "agent_private" });
    expect(memberFactCommand("set fact scope #1 to matching")).toEqual({ kind: "scope", ref: "1", scope: "matchable" });
    expect(memberFactCommand("set fact scope #1 to shareable")).toEqual({ kind: "scope", ref: "1", scope: "shareable" });
  });
});
