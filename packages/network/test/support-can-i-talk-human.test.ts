import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("can i talk to a human", () => {
  it("reads as the support question, like i want to talk to a human", () => {
    expect(memberQuestion("can i talk to a human")).toEqual({ kind: "support", namedNetwork: false });
    expect(memberQuestion("Can I speak to a human?")).toEqual({ kind: "support", namedNetwork: false });
  });
  it("keeps existing and lane readings", () => {
    expect(memberQuestion("i want to talk to a human")).toEqual({ kind: "support", namedNetwork: false });
    expect(memberQuestion("how do i contact support")).toEqual({ kind: "support", namedNetwork: false });
    expect(memberQuestion("can i talk to a human about dating")).toBeUndefined();
    expect(memberQuestion("can i talk to my human")).toBeUndefined();
  });
});
