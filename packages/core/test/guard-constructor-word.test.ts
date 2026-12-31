import { describe, expect, test } from "vitest";
import { contactVariants } from "../src/guard.ts";
import { maskPii } from "../src/pii.ts";

describe("contactVariants number words", () => {
  test("the ordinary word constructor is not read as a number word", () => {
    expect(contactVariants("I am a constructor and a teacher")).toEqual(["i am a constructor and a teacher"]);
    expect(contactVariants("call two one two")).toContain("call 2 1 2");
  });

  test("maskPii keeps the word constructor while masking a spelled phone number", () => {
    expect(maskPii("constructor, call two one two five five five zero one zero two"))
      .toBe("constructor, call [phone]");
  });
});
