import { describe, expect, test } from "vitest";
import { NOBODY_CAME } from "../src/classify.ts";

describe("net-nobody-showed-up", () => {
  test("net-nobody-showed-up", () => {
    expect(NOBODY_CAME.test("nobody showed up")).toBe(true);
    expect(NOBODY_CAME.test("no one else came")).toBe(true);
    expect(NOBODY_CAME.test("everyone showed up")).toBe(false);
  });
});
