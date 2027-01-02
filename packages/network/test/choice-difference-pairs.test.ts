import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("difference between two lanes", () => {
  it("reads any pair of lanes as the choice question", () => {
    expect(memberQuestion("what's the difference between friends and dating?")).toEqual({ kind: "choice", namedNetwork: false });
    expect(memberQuestion("what is the difference between dating and work?")).toEqual({ kind: "choice", namedNetwork: false });
    expect(memberQuestion("what's the difference between work and friends?")).toEqual({ kind: "choice", namedNetwork: false });
  });
  it("keeps existing and unrelated readings", () => {
    expect(memberQuestion("what's the difference between friends and work?")).toEqual({ kind: "choice", namedNetwork: false });
    expect(memberQuestion("do you mean dating or work?")).toEqual({ kind: "choice", namedNetwork: false });
    expect(memberQuestion("what's the difference between friends and friends?")).toBeUndefined();
  });
});
