import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("can people see me", () => {
  it("reads as the privacy question, like can people see my profile", () => {
    expect(memberQuestion("can people see me")).toEqual({ kind: "privacy", namedNetwork: false });
    expect(memberQuestion("Can other members see me?")).toEqual({ kind: "privacy", namedNetwork: false });
  });
  it("keeps existing and lane readings", () => {
    expect(memberQuestion("can people see my profile")).toEqual({ kind: "privacy", namedNetwork: false });
    expect(memberQuestion("can people see my house")).toBeUndefined();
  });
});
