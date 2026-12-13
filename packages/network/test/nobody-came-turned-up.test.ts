import { describe, expect, it } from "vitest";
import { NOBODY_CAME } from "../src/classify.ts";

describe("NOBODY_CAME turned-up form", () => {
  it("reads turned up like showed up", () => {
    expect(NOBODY_CAME.test("no one else turned up")).toBe(true);
    expect(NOBODY_CAME.test("nobody else showed up")).toBe(true);
    expect(NOBODY_CAME.test("nobody else came")).toBe(true);
  });
  it("controls: turned out is not an arrival report", () => {
    expect(NOBODY_CAME.test("nobody else turned out")).toBe(false);
    expect(NOBODY_CAME.test("somebody else turned up")).toBe(false);
  });
});
