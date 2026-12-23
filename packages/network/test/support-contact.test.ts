import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("can i contact support", () => {
  it("reads as the support question, like how do i contact support", () => {
    expect(memberQuestion("can i contact support")).toEqual({ kind: "support", namedNetwork: false });
    expect(memberQuestion("Can I contact support?")).toEqual({ kind: "support", namedNetwork: false });
  });
  it("keeps existing and lane readings", () => {
    expect(memberQuestion("how do i contact support")).toEqual({ kind: "support", namedNetwork: false });
    expect(memberQuestion("can i get a copy of my data")).toEqual({ kind: "support", namedNetwork: false });
    expect(memberQuestion("can i contact sales")).toBeUndefined();
    expect(memberQuestion("can i contact support about dating")).toBeUndefined();
  });
});
