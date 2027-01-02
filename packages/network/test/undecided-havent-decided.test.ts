import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("i haven't decided yet", () => {
  it("reads as undecided, like i don't know yet", () => {
    expect(memberQuestion("i haven't decided yet")).toEqual({ kind: "undecided", namedNetwork: false });
    expect(memberQuestion("I have not decided yet")).toEqual({ kind: "undecided", namedNetwork: false });
    expect(memberQuestion("i'm still deciding")).toEqual({ kind: "undecided", namedNetwork: false });
    expect(memberQuestion("I am still deciding!")).toEqual({ kind: "undecided", namedNetwork: false });
  });
  it("keeps existing and decided readings", () => {
    expect(memberQuestion("i don't know yet")).toEqual({ kind: "undecided", namedNetwork: false });
    expect(memberQuestion("i have decided")).toBeUndefined();
    expect(memberQuestion("i haven't decided on dinner yet")).toBeUndefined();
  });
});
