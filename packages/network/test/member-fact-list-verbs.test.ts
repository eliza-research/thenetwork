import { describe, expect, test } from "vitest";
import { memberFactCommand } from "../service/member-fact-command.ts";

describe("memberFactCommand list verbs", () => {
  test("list, view and see read like show", () => {
    expect(memberFactCommand("show my facts")).toEqual({ kind: "list", page: 1 });
    expect(memberFactCommand("list my facts")).toEqual({ kind: "list", page: 1 });
    expect(memberFactCommand("view my facts")).toEqual({ kind: "list", page: 1 });
    expect(memberFactCommand("see my facts.")).toEqual({ kind: "list", page: 1 });
    expect(memberFactCommand("see my facts page 2")).toEqual({ kind: "list", page: 2 });
  });

  test("a bad page or someone else's facts is still not a list", () => {
    expect(memberFactCommand("list my facts page 0")).toEqual({ kind: "invalid" });
    expect(memberFactCommand("see his facts")).toBeUndefined();
  });
});
