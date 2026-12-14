import { describe, expect, it } from "vitest";
import { contactVariants, findLeaks } from "../src/guard.ts";

describe("number-word normalization", () => {
  it("leaves the word constructor alone", () => {
    expect(contactVariants("the constructor called")).toEqual(["the constructor called"]);
    expect(findLeaks("mail constructor@example.com please")).toContain("contact:email");
  });
  it("still reads number words as digits", () => {
    expect(contactVariants("call two one two")).toEqual(["call 2 1 2"]);
  });
});
