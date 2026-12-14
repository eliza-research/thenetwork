import { describe, expect, test } from "vitest";
import { firstNameOf } from "../src/photo-relay.ts";

describe("firstNameOf honorifics", () => {
  test("an honorific is not read as the recipient's first name", () => {
    expect(firstNameOf("Dr. Jane Smith")).toBe("Jane");
    expect(firstNameOf("Mr John Smith")).toBe("John");
    expect(firstNameOf("Prof. Dr. Jane Smith")).toBe("Jane");
    expect(firstNameOf("Ms. Jane Smith")).toBe("Jane");
    expect(firstNameOf("Miss Jane Smith")).toBe("Jane");
    expect(firstNameOf("Rev. Jane Smith")).toBe("Jane");
  });
  test("plain names are unchanged", () => {
    expect(firstNameOf("Jane Smith")).toBe("Jane");
    expect(firstNameOf("Jane")).toBe("Jane");
    expect(firstNameOf("Dr.")).toBe("Dr");
    expect(firstNameOf("")).toBe("Your match");
    expect(firstNameOf(undefined)).toBe("Your match");
  });
});
