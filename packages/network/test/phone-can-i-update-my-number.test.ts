import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("can i update my number", () => {
  it("reads as the phone question, like can i change my number", () => {
    expect(memberQuestion("can i update my number")).toEqual({ kind: "phone", namedNetwork: false });
    expect(memberQuestion("Can I update my phone number?")).toEqual({ kind: "phone", namedNetwork: false });
  });
  it("keeps existing and lane readings", () => {
    expect(memberQuestion("how do i update my number")).toEqual({ kind: "phone", namedNetwork: false });
    expect(memberQuestion("can i change my number")).toEqual({ kind: "phone", namedNetwork: false });
    expect(memberQuestion("can i update my address")).toBeUndefined();
  });
});
