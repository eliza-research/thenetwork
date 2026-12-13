import { describe, expect, test } from "vitest";
import { CONNECTION } from "../src/outreach.ts";

describe("connection set us up", () => {
  test("set us up and pair us up are connection copy", () => {
    expect(CONNECTION.test("Set us up")).toBe(true);
    expect(CONNECTION.test("Pair us up")).toBe(true);
    expect(CONNECTION.test("Pair you")).toBe(true);
  });
});
