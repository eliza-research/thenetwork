import { describe, expect, test } from "vitest";
import { firstNameOf } from "../src/photo-relay.ts";

describe("plat-first-name-leading-punct", () => {
  test("plat-first-name-leading-punct", () => {
    expect(firstNameOf("'John")).toBe("John");
    expect(firstNameOf("-John-")).toBe("John");
    expect(firstNameOf("Mary-Jane Watson")).toBe("Mary-Jane");
    expect(firstNameOf("---")).toBe("Your match");
  });
});
