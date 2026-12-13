import { describe, expect, test } from "vitest";
import { NOBODY_CAME } from "../src/classify.ts";

describe("nobody else was there", () => {
  test("nobody/no one else was there is nobody came", () => {
    expect(NOBODY_CAME.test("Nobody else was there")).toBe(true);
    expect(NOBODY_CAME.test("No one else was there")).toBe(true);
    expect(NOBODY_CAME.test("Nobody else came")).toBe(true);
  });
});
