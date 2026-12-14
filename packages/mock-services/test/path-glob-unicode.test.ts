import { describe, expect, test } from "vitest";
import { safeMatchesPathGlob } from "../src/index.ts";

describe("safeMatchesPathGlob", () => {
  test("a question mark matches one whole character", () => {
    expect(safeMatchesPathGlob("/?", "/x")).toBe(true);
    expect(safeMatchesPathGlob("/?", "/😀")).toBe(true);
    expect(safeMatchesPathGlob("/?/status", "/😀/status")).toBe(true);
    expect(safeMatchesPathGlob("/café/?", "/café/☕")).toBe(true);
  });

  test("stars and literal characters keep their meaning", () => {
    expect(safeMatchesPathGlob("/venues/*", "/venues/😀/status")).toBe(true);
    expect(safeMatchesPathGlob("/😀/?", "/😀/x")).toBe(true);
    expect(safeMatchesPathGlob("/?", "/")).toBe(false);
    expect(safeMatchesPathGlob("/?", "/xy")).toBe(false);
    expect(safeMatchesPathGlob("/venues/?", "/shops/x")).toBe(false);
  });
});
