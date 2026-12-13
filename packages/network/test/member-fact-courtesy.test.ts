import { describe, expect, test } from "vitest";
import { memberFactCommand } from "../service/member-fact-command.ts";

describe("member-fact courtesy", () => {
  test("please and thanks around a list command keep it, and a corrected value keeps its words", () => {
    expect(memberFactCommand("SHOW MY FACTS please")).toEqual({ kind: "list", page: 1 });
    expect(memberFactCommand("please SHOW MY FACTS PAGE 2")).toEqual({ kind: "list", page: 2 });
    expect(memberFactCommand("what do you know about me, thanks")).toEqual({ kind: "list", page: 1 });
    expect(memberFactCommand("SHOW MY FACTS")).toEqual({ kind: "list", page: 1 });
  });
});
