import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-indices-matrices", () => {
  test("eng-tokenize-indices-matrices", () => {
    expect(tokenize("indices matrices")).toEqual(["index", "matrix"]);
    expect(tokenize("trails")).toEqual(["trail"]);
  });
});
