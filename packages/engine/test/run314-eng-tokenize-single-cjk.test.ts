import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-single-cjk", () => {
  test("eng-tokenize-single-cjk", () => {
    expect(tokenize("\u732b")).toEqual(["\u732b"]);
    expect(tokenize("a cat")).toEqual(["cat"]);
  });
});
