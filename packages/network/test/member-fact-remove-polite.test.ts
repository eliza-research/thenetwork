import { describe, expect, it } from "vitest";
import { memberFactCommand } from "../service/member-fact-command.ts";

describe("polite saved-fact removal command", () => {
  it("reads a removal command with a polite tail", () => {
    expect(memberFactCommand("Please remove fact #1")).toEqual({ kind: "remove", ref: "1" });
    expect(memberFactCommand("pls, delete fact 2")).toEqual({ kind: "remove", ref: "2" });
    expect(memberFactCommand("REMOVE FACT #1 please")).toEqual({ kind: "remove", ref: "1" });
    expect(memberFactCommand("Delete fact 2, thanks")).toEqual({ kind: "remove", ref: "2" });
    expect(memberFactCommand("remove fact #3, thank you so much!")).toEqual({ kind: "remove", ref: "3" });
    expect(memberFactCommand(`DELETE FACT pfr_${"a".repeat(32)} please.`)).toEqual({
      kind: "remove", ref: `pfr_${"a".repeat(32)}`,
    });
  });

  it("keeps non-direct removal texts invalid", () => {
    expect(memberFactCommand("remove fact #1 please tomorrow")).toEqual({ kind: "invalid" });
    expect(memberFactCommand("she said remove fact #1 please")).toBeUndefined();
    expect(memberFactCommand("remove fact #1?")).toEqual({ kind: "invalid" });
    expect(memberFactCommand("remove fact #1, if you can")).toEqual({ kind: "invalid" });
    expect(memberFactCommand("remove fact please")).toEqual({ kind: "invalid" });
  });
});
