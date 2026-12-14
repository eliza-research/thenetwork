import { describe, expect, test } from "vitest";
import { memberFactCommand } from "../service/member-fact-command.ts";

const ref = "pfr_" + "a".repeat(32);

describe("memberFactCommand erase fact", () => {
  test("erase removes a saved fact like delete and remove", () => {
    expect(memberFactCommand(`delete fact ${ref}`)).toEqual({ kind: "remove", ref });
    expect(memberFactCommand(`erase fact ${ref}`)).toEqual({ kind: "remove", ref });
    expect(memberFactCommand("erase fact #1")).toEqual({ kind: "remove", ref: "1" });
  });

  test("erasing without a reference or another target is not a removal", () => {
    expect(memberFactCommand("erase fact")).toEqual({ kind: "invalid" });
    expect(memberFactCommand("erase my profile")).toBeUndefined();
  });
});
