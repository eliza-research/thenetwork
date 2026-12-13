import { describe, expect, test } from "vitest";
import { isDatingIntakeSource } from "../src/constants.ts";

describe("isDatingIntakeSource padding", () => {
  test("a padded source still reads", () => {
    expect(isDatingIntakeSource(" tinder ")).toBe(true);
    expect(isDatingIntakeSource("Hinge")).toBe(true);
    expect(isDatingIntakeSource("instagram")).toBe(false);
  });
});
