import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-oes-plural", () => {
  test("eng-tokenize-oes-plural", () => {
    expect(tokenize("tomatoes heroes")).toEqual(["tomato", "hero"]);
    expect(tokenize("shoes trails")).toEqual(["shoe", "trail"]);
  });
});
