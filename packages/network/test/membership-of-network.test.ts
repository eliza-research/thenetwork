import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("am I a member of the network", () => {
  it("reads as the membership question, naming the network", () => {
    expect(memberQuestion("am i a member of the network?")).toEqual({
      kind: "membership",
      namedNetwork: true,
    });
    expect(memberQuestion("am i a member of ntwrk.party?")).toEqual({
      kind: "membership",
      namedNetwork: true,
    });
  });

  it("keeps existing and unrelated readings", () => {
    expect(memberQuestion("am i a member?")).toEqual({
      kind: "membership",
      namedNetwork: false,
    });
    expect(memberQuestion("am i in the network?")).toEqual({
      kind: "membership",
      namedNetwork: true,
    });
    expect(memberQuestion("am i a member of the gym?")).toBeUndefined();
  });
});
