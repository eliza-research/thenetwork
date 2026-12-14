import { describe, expect, test } from "vitest";
import { memberFactCommand } from "../service/member-fact-command.ts";

describe("memberFactCommand polite read", () => {
  test("a courtesy word reads like the bare list command", () => {
    expect(memberFactCommand("show my facts")).toEqual({ kind: "list", page: 1 });
    expect(memberFactCommand("show my facts please")).toEqual({ kind: "list", page: 1 });
    expect(memberFactCommand("please show my facts")).toEqual({ kind: "list", page: 1 });
    expect(memberFactCommand("show my facts page 2, thanks")).toEqual({ kind: "list", page: 2 });
    expect(memberFactCommand("what do you know about me please")).toEqual({ kind: "list", page: 1 });
  });

  test("a bad page or someone else's facts is still not a list", () => {
    expect(memberFactCommand("show my facts page 0 please")).toEqual({ kind: "invalid" });
    expect(memberFactCommand("show his facts please")).toBeUndefined();
  });
});
