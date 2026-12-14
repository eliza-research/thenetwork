import { describe, expect, test } from "vitest";
import { memberFactCommand } from "../service/member-fact-command.ts";

describe("memberFactCommand ordinal page", () => {
  test("an ordinal page reads like the digit page", () => {
    expect(memberFactCommand("show my facts page 2")).toEqual({ kind: "list", page: 2 });
    expect(memberFactCommand("show my facts page two")).toEqual({ kind: "list", page: 2 });
    expect(memberFactCommand("show my facts page 2nd")).toEqual({ kind: "list", page: 2 });
    expect(memberFactCommand("show my facts page third")).toEqual({ kind: "list", page: 3 });
  });

  test("a wrong suffix or a zero page is still invalid", () => {
    expect(memberFactCommand("show my facts page 2th")).toEqual({ kind: "invalid" });
    expect(memberFactCommand("show my facts page 0")).toEqual({ kind: "invalid" });
  });
});
