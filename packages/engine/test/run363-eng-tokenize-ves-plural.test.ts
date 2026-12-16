import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-ves-plural", () => {
  test("eng-tokenize-ves-plural", () => {
    expect(tokenize("wolves shelves")).toEqual(["wolf", "shelf"]);
    expect(tokenize("trails")).toEqual(["trail"]);
  });
});
