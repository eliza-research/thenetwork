import { describe, expect, test } from "vitest";
import { memberFactCommand } from "../service/member-fact-command.ts";

const ref = `pfr_${"a".repeat(32)}`;

describe("member-fact scope spelling", () => {
  test("the private scope written with a hyphen or space still sets it", () => {
    expect(memberFactCommand(`SET FACT SCOPE ${ref} TO agent-private`))
      .toEqual({ kind: "scope", ref, scope: "agent_private" });
    expect(memberFactCommand(`SET FACT SCOPE ${ref} TO agent private`))
      .toEqual({ kind: "scope", ref, scope: "agent_private" });
    expect(memberFactCommand(`SET FACT SCOPE ${ref} TO shareable`))
      .toEqual({ kind: "scope", ref, scope: "shareable" });
  });
});
