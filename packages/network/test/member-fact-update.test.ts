import { describe, expect, test } from "vitest";
import { memberFactCommand } from "../service/member-fact-command.ts";

const ref = "pfr_" + "a".repeat(32);

describe("memberFactCommand update fact", () => {
  test("update corrects a saved fact like correct and edit", () => {
    expect(memberFactCommand(`correct fact ${ref} to tea`)).toEqual({ kind: "correct", ref, value: "tea" });
    expect(memberFactCommand(`update fact ${ref} to tea`)).toEqual({ kind: "correct", ref, value: "tea" });
    expect(memberFactCommand("update fact #1 to tea")).toEqual({ kind: "correct", ref: "1", value: "tea" });
  });

  test("updating without a reference or a value is not a correction", () => {
    expect(memberFactCommand("update fact to tea")).toEqual({ kind: "invalid" });
    expect(memberFactCommand(`update fact ${ref}`)).toEqual({ kind: "invalid" });
    expect(memberFactCommand("update my profile")).toBeUndefined();
  });
});
