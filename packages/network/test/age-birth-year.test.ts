import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("birth year age question", () => {
  it("reaches the age answer the reply already describes", () => {
    expect(memberQuestion("why do you need my birth year?")).toEqual({ kind: "age", namedNetwork: false });
    expect(memberQuestion("why do you ask for my year of birth?")).toEqual({ kind: "age", namedNetwork: false });
    expect(memberQuestion("do i need to share my birth year?")).toEqual({ kind: "age", namedNetwork: false });
    expect(memberQuestion("i don't want to share my birth year")).toEqual({ kind: "age", namedNetwork: false });
  });

  it("keeps existing and unrelated readings", () => {
    expect(memberQuestion("why do you need my birthday?")).toEqual({ kind: "age", namedNetwork: false });
    expect(memberQuestion("why do you need my birth city?")).toBeUndefined();
    expect(memberQuestion("what year were you born?")).toBeUndefined();
  });
});
