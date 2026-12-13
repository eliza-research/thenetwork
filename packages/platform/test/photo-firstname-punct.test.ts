import { describe, expect, it } from "vitest";
import { firstNameOf } from "../src/photo-relay.ts";
describe("firstNameOf punctuation", () => {
  it("a punctuation-only token is not a first name", () => {
    expect(firstNameOf("---")).toBe("Your match");
    expect(firstNameOf("--- Smith")).toBe("Your match");
    expect(firstNameOf("Mary-Jane Smith")).toBe("Mary-Jane");
  });
});
