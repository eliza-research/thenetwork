import { describe, expect, test } from "vitest";
import { memberFactCommand } from "../service/member-fact-command.ts";

describe("memberFactCommand view and see", () => {
  test("view and see list my facts like show, page included", () => {
    expect(memberFactCommand("show my facts")).toEqual({ kind: "list", page: 1 });
    expect(memberFactCommand("view my facts")).toEqual({ kind: "list", page: 1 });
    expect(memberFactCommand("see my facts page 2")).toEqual({ kind: "list", page: 2 });
  });

  test("another member's facts or deleting mine is not a list", () => {
    expect(memberFactCommand("view your facts")).toBeUndefined();
    expect(memberFactCommand("delete my facts")).toBeUndefined();
  });
});
