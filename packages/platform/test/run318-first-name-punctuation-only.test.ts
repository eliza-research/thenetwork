import { describe, expect, test } from "vitest";
import { firstNameOf } from "../src/photo-relay.ts";

describe("first-name-punctuation-only", () => {
  test("first-name-punctuation-only", () => {
    expect(firstNameOf("-")).toBe("Your match");
    expect(firstNameOf("'")).toBe("Your match");
    expect(firstNameOf("Mary-Jane Watson")).toBe("Mary-Jane");
  });
});
